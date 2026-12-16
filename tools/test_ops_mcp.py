"""AWS-free unit tests. Run with python -m unittest discover -s tools -p test_ops_mcp.py."""
import json
import os
import sys
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy/terraform/app/ops-mcp"))
import operations
import server

ID = "4bc3898a-637b-43b0-95fb-142f18a5c806"
ENV = dict(RESOURCE="https://api.example/mcp", ISSUER="https://auth.example", CLIENT_ID="client",
           MAIN="queue", DETAIL="detail-queue", UPLOAD="upload-queue", DEFINITION_PREFIX="arn:def/bcar-prod-",
           DRAFT_DEFINITION="arn:def/bcar-prod-job:2", SCHEDULE_HOURS="2,6,12,16,21,23",
           LOG_GROUP="batch", LOCK_TABLE="locks", GEO_COLLECTION="geo", GEO_APPROVAL="approval")
JOB = dict(jobId=ID, jobName="collect-draft", jobQueue="queue", jobDefinition=ENV["DRAFT_DEFINITION"],
           status="SUCCEEDED", createdAt=10000000, container={"logStreamName": "private", "environment": ["secret"]})


def event(body, operator=False):
    claims = {"iss": ENV["ISSUER"], "client_id": "client", "scope": "bcar/ops", "token_use": "access"}
    if operator:
        claims["cognito:groups"] = "[operators]"
    return {"routeKey": "POST /mcp", "headers": {"content-type": "application/json"},
            "requestContext": {"authorizer": {"jwt": {"claims": claims}}}, "body": json.dumps(body)}


def message(method, **params):
    return {"jsonrpc": "2.0", "id": 5, "method": method, "params": params}


def rpc(body, operator=False):
    return json.loads(server.handler(event(body, operator), None)["body"])


@patch.dict(os.environ, ENV)
class ProtocolTests(unittest.TestCase):
    def test_mcp_handshake_and_discovery(self):
        r = rpc(message("initialize", protocolVersion="2025-06-18"))
        self.assertEqual("2025-06-18", r["result"]["protocolVersion"])
        self.assertEqual(202, server.handler(event({"jsonrpc": "2.0", "method": "notifications/initialized"}), None)["statusCode"])
        self.assertEqual(405, server.handler({"routeKey": "GET /mcp"}, None)["statusCode"])
        for path in ("", "/mcp"):
            r = server.handler({"routeKey": "GET /.well-known/oauth-protected-resource" + path}, None)
            self.assertEqual(ENV["RESOURCE"], json.loads(r["body"])["resource"])

    def test_unauthorized_requests_never_reach_tools(self):
        for invalid in ({"token_use": "id"}, {"client_id": "foreign"}, {"aud": "elsewhere"},
                        {"scope": "other"}, {"iss": "untrusted"}, None):
            request = event(message("tools/list"))
            if invalid:
                request["requestContext"]["authorizer"]["jwt"]["claims"].update(invalid)
            else:
                request.pop("requestContext")
                request["headers"]["authorization"] = "Bearer unverified"
            self.assertEqual(403, server.handler(request, None)["statusCode"])
        request = event(message("tools/list"))
        request["headers"]["origin"] = "https://untrusted.example"
        self.assertEqual(403, server.handler(request, None)["statusCode"])

    @patch.object(operations, "call")
    def test_readers_cannot_submit_and_no_batch_overrides(self, call):
        self.assertEqual(4, len(rpc(message("tools/list"))["result"]["tools"]))
        self.assertEqual(5, len(rpc(message("tools/list"), True)["result"]["tools"]))
        args = dict(request_id=ID, confirm="collect-draft")
        for admin, bad in [(False, args), (True, {}), (True, dict(args, command="other")),
                           (True, dict(args, confirm="sync-upload")), (True, dict(args, request_id="bad"))]:
            r = rpc(message("tools/call", name="run_batch", arguments=bad), admin)
            self.assertEqual(-32602, r["error"]["code"])
        request = message("tools/call", name="run_batch", arguments=args)
        del request["id"]
        self.assertEqual(-32600, rpc(request, True)["error"]["code"])
        call.assert_not_called()
        call.return_value = {"job_id": ID}
        self.assertEqual({"job_id": ID}, rpc(message("tools/call", name="run_batch", arguments=args), True)["result"]["structuredContent"])

    @patch.object(operations, "call", side_effect=RuntimeError("private info"))
    def test_no_internal_error_text(self, _):
        r = rpc(message("tools/call", name="get_geo_status"))
        self.assertTrue(r["result"]["isError"])
        self.assertNotIn("private info", str(r))


@patch.dict(os.environ, ENV)
class OperationTests(unittest.TestCase):
    def setUp(self):
        self.batch, self.logs, self.db, self.builds = Mock(), Mock(), Mock(), Mock()
        clients = {"batch": self.batch, "logs": self.logs, "dynamodb": self.db, "codebuild": self.builds}
        patcher = patch.object(operations, "client", side_effect=lambda key, **kw: clients[key])
        patcher.start()
        self.addCleanup(patcher.stop)
        self.batch.list_jobs.return_value = {"jobSummaryList": []}
        self.batch.describe_jobs.return_value = {"jobs": [JOB]}
        self.batch.submit_job.return_value = {"jobId": ID}
        self.db.get_item.return_value = {}
        self.db.exceptions.TransactionCanceledException = ValueError

    def test_scope_and_safe_fields(self):
        for k in ("jobQueue", "jobDefinition", "jobName"):
            self.batch.describe_jobs.return_value = {"jobs": [dict(JOB, **{k: "other"})]}
            with self.assertRaises(operations.Rejected):
                operations.call("get_batch_logs", {"job_id": ID})
        self.logs.get_log_events.assert_not_called()
        self.assertNotIn("secret", str(operations.summary(JOB)))

    def test_latest_success_and_log_projection(self):
        self.batch.list_jobs.side_effect = [
            {"jobSummaryList": [{"status": "FAILED"}], "nextToken": "cursor"},
            {"jobSummaryList": [JOB]},
        ]
        self.logs.get_log_events.side_effect = [
            {"events": [{"message": "Draft scan completed: scanned=57055, new=8, updated=292, deactivated=62 secret"},
                        {"message": "Draft scan checksum mismatch: page=2, retry=1"}], "nextForwardToken": "p"},
            {"events": [{"message": "Drafts reconciled: collected=24487, unique=22233, changed=362"}], "nextForwardToken": "p"},
        ]
        result = operations.call("get_collection_stats", {})
        self.assertNotIn("secret", str(result))
        data = result["attempt_logs"][0]
        self.assertFalse(data["truncated"])
        self.assertEqual(57055, data["metrics"]["scanned"])
        self.assertEqual(362, data["metrics"]["changed"])
        self.assertEqual(1, data["errors"]["checksum_retry"])

    def test_geo_projects_only(self):
        self.builds.list_builds_for_project.side_effect = [{"ids": ["latest"]}, {"ids": []}]
        self.builds.batch_get_builds.return_value = {"builds": [
            dict(projectName="geo", buildStatus="SUCCEEDED", buildNumber=8, startTime=datetime.now(operations.KST), environment="secret")
        ]}
        r = operations.geo_status()
        self.assertEqual("SUCCEEDED", r["collection"]["status"])
        self.assertIsNone(r["approval"])
        self.assertNotIn("secret", str(r))

    def test_guard_around_korea_schedule(self):
        for h, m in [(11, 10), (12, 0), (12, 15)]:
            with self.assertRaises(operations.Rejected):
                operations.check_window(datetime(2026, 12, 16, h, m, tzinfo=operations.KST).timestamp())
        operations.check_window(datetime(2026, 12, 20, 12, 0, tzinfo=operations.KST).timestamp())

    @patch.object(operations, "check_window")
    def test_runs_only_draft_once(self, _):
        self.assertEqual(ID, operations.run_draft(ID)["job_id"])
        self.assertEqual(2, len(self.db.transact_write_items.call_args.kwargs["TransactItems"]))
        self.batch.submit_job.assert_called_once_with(
            jobName="collect-draft", jobDefinition=ENV["DRAFT_DEFINITION"], jobQueue="queue",
            containerOverrides={"command": ["--job=collect-draft", "--next=false"]})
        self.db.get_item.return_value = {"Item": {"jobId": {"S": ID}}}
        self.assertTrue(operations.run_draft(ID)["replayed"])
        self.batch.submit_job.assert_called_once()

    @patch.object(operations, "check_window")
    def test_running_concurrent_or_unknown_cannot_submit(self, _):
        self.batch.list_jobs.return_value = {"jobSummaryList": [{"jobName": "collect-detail-shards7"}]}
        with self.assertRaises(operations.Rejected):
            operations.run_draft(ID)
        self.db.transact_write_items.assert_not_called()
        self.batch.list_jobs.return_value = {"jobSummaryList": []}
        self.db.transact_write_items.side_effect = ValueError()
        with self.assertRaises(operations.Rejected):
            operations.run_draft(ID)
        self.db.get_item.return_value = {"Item": {"expires": {"N": "123"}}}
        with self.assertRaises(operations.Rejected):
            operations.run_draft(ID)
        self.batch.submit_job.assert_not_called()
