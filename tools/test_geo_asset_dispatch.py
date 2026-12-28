import importlib.util
import os
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

path = Path(__file__).resolve().parents[1] / "deploy/terraform/app/asset_dispatch.py"
spec = importlib.util.spec_from_file_location("asset_dispatch", path)
dispatch = importlib.util.module_from_spec(spec)
with patch("boto3.client"):
    spec.loader.exec_module(dispatch)


class DispatchTest(unittest.TestCase):
    def setUp(self):
        self.batch, self.dynamo = Mock(), Mock()
        self.batch.submit_job.return_value = {"jobId": "id"}
        for context in (
            patch.dict(os.environ, REFERENCE_TABLE="table", PHOTO_JOB="photo-job", REPORT_JOB="report-job", JOB_QUEUE="queue"),
            patch.object(dispatch, "batch", self.batch),
            patch.object(dispatch, "dynamo", self.dynamo),
            patch.object(dispatch.time, "time", return_value=1234),
        ):
            context.start()
            self.addCleanup(context.stop)

    def test_no_work_does_not_start_a_container(self):
        self.dynamo.query.return_value = {"Count": 0}
        self.assertEqual("idle", dispatch.handler({"kind": "photo"}, None))
        query = self.dynamo.query.call_args.kwargs
        self.assertEqual("table", query["TableName"])
        self.assertTrue(query["ConsistentRead"])
        self.assertEqual("COUNT", query["Select"])
        self.assertEqual("listingId = :queue", query["KeyConditionExpression"])
        self.assertEqual(
            "(attribute_not_exists(retryAfter) OR retryAfter <= :now) AND "
            "(attribute_not_exists(leaseUntil) OR leaseUntil <= :now)", query["FilterExpression"],
        )
        self.assertEqual({":queue": {"S": "asset-photo-queue:thebestcar"}, ":now": {"N": "1234000"}},
                         query["ExpressionAttributeValues"])
        self.batch.submit_job.assert_not_called()

    def test_filtered_page_does_not_hide_ready_report(self):
        key = {"listingId": {"S": "asset-report-queue:thebestcar"}, "referenceId": {"S": "token"}}
        self.dynamo.query.side_effect = [{"Count": 0, "LastEvaluatedKey": key}, {"Count": 2, "LastEvaluatedKey": key}]
        self.assertEqual("submitted", dispatch.handler({"kind": "report"}, None))
        self.assertEqual(2, self.dynamo.query.call_count)
        self.assertEqual(key, self.dynamo.query.call_args.kwargs["ExclusiveStartKey"])
        self.assertEqual(key["listingId"], self.dynamo.query.call_args.kwargs["ExpressionAttributeValues"][":queue"])
        self.batch.submit_job.assert_called_once_with(jobName="asset-report-incremental", jobQueue="queue", jobDefinition="report-job")

    def test_caller_cannot_select_arbitrary_job_or_queue(self):
        with self.assertRaises(KeyError):
            dispatch.handler({"kind": "other"}, None)
        self.dynamo.query.assert_not_called()
        self.dynamo.query.return_value = {"Count": 3}
        dispatch.handler({"kind": "photo", "JobQueue": "other", "JobDefinition": "other"}, None)
        self.batch.submit_job.assert_called_once_with(jobName="asset-incremental", jobQueue="queue", jobDefinition="photo-job")

    def test_errors_are_not_mistaken_for_idle_queues(self):
        self.dynamo.query.side_effect = RuntimeError("throttled")
        with self.assertRaisesRegex(RuntimeError, "throttled"):
            dispatch.handler({"kind": "photo"}, None)
        self.batch.submit_job.assert_not_called()
