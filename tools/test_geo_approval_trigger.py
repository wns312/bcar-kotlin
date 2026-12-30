import hashlib
import importlib.util
import json
import os
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from test_geo_refresh_preview import Bucket

trigger_path = Path(__file__).resolve().parents[1] / "deploy/terraform/app/geo-refresh/trigger.py"
spec = importlib.util.spec_from_file_location("geo_trigger", trigger_path)
trigger = importlib.util.module_from_spec(spec)
with patch("boto3.client"):
    spec.loader.exec_module(trigger)


class ApprovalTriggerTest(unittest.TestCase):
    def setUp(self):
        self.bucket = Bucket()
        self.bucket.head_object = Mock(return_value={"ETag": '"current"'})
        self.builds = Mock()
        self.builds.list_builds_for_project.return_value = {"ids": []}
        self.builds.start_build.return_value = {"build": {"id": "test"}}

    def check_queue(self):
        with patch.object(trigger, "builds", self.builds):
            trigger.reconcile_approvals(self.bucket, "private", "approval-project")

    def previous_build(self, revision, complete, attempt):
        self.builds.list_builds_for_project.return_value = {"ids": ["previous"]}
        self.builds.batch_get_builds.return_value = {"builds": [{
            "buildComplete": complete,
            "environment": {"environmentVariables": [
                {"name": "GEO_APPROVAL_REVISION", "value": revision},
                {"name": "GEO_APPROVAL_ATTEMPT", "value": str(attempt)},
            ]},
        }]}

    def test_duplicate_timer_delivery_reuses_the_collection_token_until_new_work_or_retry(self):
        dynamo = Mock()
        env = {"REFERENCE_TABLE": "references", "BUILD_PROJECT": "collection"}

        def tick(watermark):
            dynamo.get_item.return_value = {"Item": {"collectionWatermark": {"N": str(watermark)}}}
            trigger.handler({"source": "aws.events"}, None)
            return self.builds.start_build.call_args.kwargs["idempotencyToken"]

        with patch.dict(os.environ, **env), patch.object(trigger, "dynamo", dynamo), patch.object(
            trigger, "builds", self.builds,
        ):
            first = tick(100)
            self.assertEqual(first, tick(100))
            self.assertNotEqual(first, tick(101))
            self.previous_build("unused", True, 1)
            last = self.builds.batch_get_builds.return_value["builds"][0]
            last["environment"]["environmentVariables"] = [{"name": "GEO_COLLECTION_WATERMARK", "value": "100"}]
            last.update(buildStatus="FAILED", endTime=Mock())
            last["endTime"].timestamp.return_value = 0
            self.assertNotEqual(first, tick(100))
            last["buildStatus"] = "SUCCEEDED"
            self.builds.start_build.reset_mock()
            trigger.handler({"source": "aws.events"}, None)
            self.builds.start_build.assert_not_called()

    def test_serializes_edits_and_stops_when_the_latest_release_is_live(self):
        self.previous_build("older", False, 1)
        self.check_queue()
        self.builds.start_build.assert_not_called()
        self.previous_build("older", True, 3)
        self.check_queue()
        self.builds.start_build.assert_called_once_with(
            projectName="approval-project",
            idempotencyToken=hashlib.sha256(b"approval-project:current:1").hexdigest(),
            environmentVariablesOverride=[
                {"name": "GEO_APPROVAL_REVISION", "value": "current", "type": "PLAINTEXT"},
                {"name": "GEO_APPROVAL_ATTEMPT", "value": "1", "type": "PLAINTEXT"},
            ],
        )
        self.bucket.objects["geo-public/inventory/current.json"] = b'{"approvalRevision":"current"}'
        self.check_queue()
        self.builds.start_build.assert_called_once()

    def test_retries_unpublished_revision_and_reports_terminal_failure(self):
        key = "geo-public/progress/current.json"
        self.previous_build("current", True, 1)
        self.check_queue()
        self.assertEqual(2, json.loads(self.bucket.objects[key])["attempt"])
        self.previous_build("current", True, 3)
        self.check_queue()
        self.assertEqual("failed", json.loads(self.bucket.objects[key])["stage"])
        self.builds.start_build.assert_called_once()

    def test_webhook_rechecks_private_state_and_rejects_invalid_tokens_before_io(self):
        request = {"requestContext": {}, "routeKey": "POST /approvals", "headers": {}}
        env = {"APPROVAL_PROJECT": "approval-project", "APPROVAL_AUTH_SHA256": hashlib.sha256(b"Bearer test").hexdigest()}
        with patch.dict(os.environ, env), patch.object(trigger, "builds", self.builds), patch.object(
            trigger, "approval_storage", return_value=(self.bucket, "private"),
        ) as storage:
            for token in ("", "Bearer invalid", "test"):
                request["headers"]["authorization"] = token
                self.assertEqual(403, trigger.handler(request, None)["statusCode"])
            storage.assert_not_called()
            request["headers"]["authorization"] = "Bearer test"
            request["body"] = '{"source":"aws.batch","project":"other"}'
            self.assertEqual(204, trigger.handler(request, None)["statusCode"])
            self.assertEqual("approval-project", self.builds.start_build.call_args.kwargs["projectName"])
            self.previous_build("current", False, 1)
            self.assertEqual(204, trigger.handler(request, None)["statusCode"])
            self.builds.start_build.assert_called_once()
            receipt = json.loads(self.bucket.objects["geo-public/progress/last-notification.json"])
            self.assertEqual("busy", receipt["result"])

    def test_terminal_event_processes_an_edit_that_arrived_during_a_build(self):
        event = {"source": "aws.codebuild", "detail": {
            "project-name": "approval-project", "build-status": "SUCCEEDED",
            "build-id": "arn:aws:codebuild:region:account:build/approval-project:older",
        }}
        with patch.dict(os.environ, APPROVAL_PROJECT="approval-project"), patch.object(
            trigger, "approval_storage", return_value=(self.bucket, "private"),
        ), patch.object(trigger, "builds", self.builds):
            self.previous_build("older", False, 1)
            self.builds.batch_get_builds.return_value["builds"][0]["id"] = "approval-project:older"
            with self.assertRaisesRegex(RuntimeError, "terminal CodeBuild"):
                trigger.handler(event, None)
            self.previous_build("older", True, 1)
            self.assertEqual("started", trigger.handler(event, None))
            self.bucket.objects["geo-public/inventory/current.json"] = b'{"approvalRevision":"current"}'
            self.assertEqual("current", trigger.handler(event, None))
            self.builds.start_build.assert_called_once()

    def test_unrelated_events_and_old_timer_do_not_start_approval_work(self):
        with patch.dict(os.environ, APPROVAL_PROJECT="approval-project"), patch.object(
            trigger, "approval_storage",
        ) as storage:
            trigger.handler({"source": "bcar.approvals"}, None)
            for project, status in [("collection", "SUCCEEDED"), ("approval-project", "IN_PROGRESS")]:
                trigger.handler({
                    "source": "aws.codebuild", "detail": {"project-name": project, "build-status": status},
                }, None)
            storage.assert_not_called()
