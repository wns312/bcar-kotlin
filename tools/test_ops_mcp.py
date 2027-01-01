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
    @patch.dict(os.environ, AGENT_ROLE_ID="agent-role")
    @patch.object(operations, "call")
    def test_agent_requires_iam_and_cannot_inherit_operator_access(self, call):
        request = event(message("tools/list"), operator=True)
        request["routeKey"] = "POST /agent/mcp"
        request["headers"]["x-user-id"] = "agent-role:forged"
        auth = request["requestContext"]["authorizer"]
        for principal in ["", "other-role:session", "agent-role-extra:session"]:
            auth["iam"] = {"userId": principal}
            self.assertEqual(403, server.handler(request, None)["statusCode"])
        auth["iam"] = {"userId": "agent-role:lambda"}
        def send():
            return json.loads(server.handler(request, None)["body"])
        self.assertEqual(server.AGENT_READS, {item["name"] for item in send()["result"]["tools"]})
        request["body"] = json.dumps(message("tools/call", name="run_batch",
                                             arguments=dict(request_id=ID, confirm="collect-draft")))
        self.assertEqual(-32602, send()["error"]["code"])
        call.assert_not_called()
        request["body"] = json.dumps(message("tools/call", name="get_batch_status", arguments={}))
        call.return_value = {"status": "SUCCEEDED"}
        self.assertEqual(call.return_value, send()["result"]["structuredContent"])
        call.assert_called_once_with("get_batch_status", {})

    @patch.dict(os.environ, AGENT_ROLE_ID="admin", STAFF_AGENT_ROLE_ID="staff")
    @patch.object(operations, "call")
    def test_agent_identities_are_not_interchangeable(self, call):
        for path, role, other in [("agent", "admin", "staff"), ("staff-agent", "staff", "admin")]:
            request = event(message("tools/list"), operator=True)
            request["routeKey"] = f"POST /{path}/mcp"
            auth = request["requestContext"]["authorizer"]
            auth["iam"] = {"userId": other + ":session"}
            self.assertEqual(403, server.handler(request, None)["statusCode"])
            auth["iam"] = {"userId": role + ":session"}
            result = json.loads(server.handler(request, None)["body"])["result"]
            self.assertEqual(server.AGENT_READS, {t["name"] for t in result["tools"]})
            request["body"] = json.dumps(message("tools/call", name="run_batch",
                                                 arguments=dict(request_id=ID, confirm="collect-draft")))
            self.assertEqual(-32602, json.loads(server.handler(request, None)["body"])["error"]["code"])
        call.assert_not_called()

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
        self.assertEqual(5, len(rpc(message("tools/list"))["result"]["tools"]))
        self.assertEqual(11, len(rpc(message("tools/list"), True)["result"]["tools"]))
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

    @patch.object(operations, "call")
    def test_error_tool_requires_only_job_id(self, call):
        name = "get_batch_error_logs"
        tool = next(t for t in rpc(message("tools/list"))["result"]["tools"] if t["name"] == name)
        self.assertTrue(tool["annotations"]["readOnlyHint"])
        for args in ({}, {"job_id": "invalid"}, {"job_id": ID, "stream": "other"},
                     {"job_id": ID, "logGroupName": "other"}, {"job_id": ID, "filter": ".*"}):
            self.assertEqual(-32602, rpc(message("tools/call", name=name, arguments=args))["error"]["code"])
        call.assert_not_called()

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
            self.batch.describe_jobs.return_value = {"jobs": [dict(JOB, status="FAILED", **{k: "other"})]}
            with self.assertRaises(operations.Rejected):
                operations.call("get_batch_error_logs", {"job_id": ID})
        self.logs.get_log_events.assert_not_called()
        self.assertNotIn("secret", str(operations.summary(JOB)))

    def test_recent_sync_compares_pages_and_projects_only_counts(self):
        active = dict(JOB, status="RUNNING", jobName="sync-upload-userprivate", jobQueue=ENV["UPLOAD"],
                      jobDefinition=ENV["DEFINITION_PREFIX"] + "sync-upload-job:3")
        stale = dict(active, status="SUCCEEDED", createdAt=3, jobId="old")
        ignored = dict(active, jobName="outside", createdAt=99999999, jobId="other")

        def listing(jobQueue, filters, maxResults, nextToken=None):
            self.assertEqual(ENV["UPLOAD"], jobQueue)
            self.assertEqual("AFTER_CREATED_AT", filters[0]["name"])
            if not nextToken:
                return {"jobSummaryList": [stale, ignored], "nextToken": "page2"}
            return {"jobSummaryList": [active]}

        self.batch.list_jobs.side_effect = listing
        self.batch.describe_jobs.return_value = {"jobs": [active]}
        result = operations.call("get_batch_status", {"kind": "sync-upload"})
        self.batch.describe_jobs.assert_called_once_with(jobs=[ID])
        self.assertEqual("RUNNING", result["status"])
        self.assertNotIn("private", str(result))
        finished = dict(active, status="SUCCEEDED")
        self.logs.get_log_events.return_value = {"events": [{"message": (
            "Job 'sync-upload' completed: user=private onSite=188 removed=12 released=12 uploaded=12 failed=0")}]}
        summary = operations.log_summary(finished)
        self.assertEqual({"onSite": 188, "removed": 12, "released": 12, "uploaded": 12, "failed": 0},
                         summary["attempt_logs"][0]["metrics"])
        self.assertNotIn("private", str(summary))

    def test_only_failed_jobs(self):
        for status in ("SUCCEEDED", "RUNNING", "SUBMITTED"):
            self.batch.describe_jobs.return_value = {"jobs": [dict(JOB, status=status)]}
            with self.assertRaises(operations.Rejected):
                operations.call("get_batch_error_logs", {"job_id": ID})
        self.logs.get_log_events.assert_not_called()

    def test_error_excerpts_are_scoped_ordered_and_scrubbed(self):
        job = dict(JOB, status="FAILED", jobName="sync-upload-userprivate", jobQueue=ENV["UPLOAD"],
                   jobDefinition=ENV["DEFINITION_PREFIX"] + "sync-upload-job:3")
        self.batch.describe_jobs.return_value = {"jobs": [job]}
        failed = ("Job 'sync-upload' failed: user=private onSite=20 removed=2 released=3 "
                  "uploaded=4 failed=0 — 무료 등록 한도 소진")
        page = {"events": [
            {"timestamp": 2000, "message": "ERROR private: 무료 등록 한도 소진 (https://secret/?token=abcdef). 남은 12대는 건너뛴다"},
            {"timestamp": 3000, "message": failed}]}
        self.logs.get_log_events.side_effect = [
            dict(page, nextBackwardToken="a"), {"events": [], "nextBackwardToken": "b"},
            {"events": [{"timestamp": 1000, "message": (
                "ERROR private 010-1111-2222 123가4567 password=secret\n"
                "Caused by: PlaywrightException: net::ERR_CERT_DATE_INVALID https://secret\n"
                "at jyk.bcar.TargetAdminLogin.doAct(TargetAdminLogin.kt:20)")}], "nextBackwardToken": "b"},
            page,
        ]
        response = rpc(message("tools/call", name="get_batch_error_logs", arguments={"job_id": ID}))
        data = response["result"]["structuredContent"]["attempt_logs"][0]
        self.assertFalse(data["truncated"])
        self.assertEqual([["Caused by:", "PlaywrightException", "ERR_CERT_DATE_INVALID"],
                          ["TargetAdminLogin.kt:20"], ["무료 등록 한도 소진", "남은 12대는 건너뛴다"],
                          ["Job 'sync-upload' failed:", "onSite=20 removed=2 released=3 uploaded=4 failed=0",
                           "무료 등록 한도 소진"]], [line["fragments"] for line in data["entries"]])
        self.assertEqual(operations.timestamp(3000), data["entries"][-1]["time"])
        self.assertEqual(dict(logGroupName="batch", logStreamName="private", startFromHead=False, limit=250,
                              nextToken="b"), self.logs.get_log_events.call_args.kwargs)
        summary = operations.call("get_batch_logs", {"job_id": ID})
        log = summary["attempt_logs"][0]
        self.assertEqual(2, log["errors"]["upload_quota_exhausted"])
        self.assertEqual("무료 등록 한도 소진", log["matched_markers"]["upload_quota_exhausted"])
        self.assertEqual(4, log["metrics"]["uploaded"])
        self.assertEqual(data["entries"][-2:], log["error_sample"])
        for value in ("private", "secret", "010-", "123가4567", "abcdef"):
            self.assertNotIn(value, str((response, summary)))

    def test_failure_sample_uses_existing_pages_and_tails_safe_spans(self):
        self.logs.get_log_events.return_value = {"events": [
            {"timestamp": i * 1000, "message": "TimeoutError: Timeout 30000ms exceeded\n"
             "waiting for selector #_carManagement > table https://private/?password=secret"}
            for i in range(1, 10)
        ]}
        log = operations.log_summary(dict(JOB, status="FAILED"))["attempt_logs"][0]
        self.logs.get_log_events.assert_called_once()
        self.assertEqual(12, len(log["error_sample"]))
        self.assertEqual(operations.timestamp(4000), log["error_sample"][0]["time"])
        self.assertEqual(["waiting for selector", "#_carManagement > table"], log["error_sample"][-1]["fragments"])
        self.assertNotIn("private", str(log))
        self.assertNotIn("secret", str(log))
        self.assertNotIn("error_sample", operations.log_summary(JOB)["attempt_logs"][0])

    def test_error_log_bounds_and_missing_stream(self):
        job = dict(JOB, status="FAILED", container={})
        self.assertEqual([], operations.error_logs(job)["attempt_logs"])
        self.logs.get_log_events.assert_not_called()
        job["attempts"] = [{"container": {"logStreamName": str(i)}} for i in range(4)]
        job["container"] = job["attempts"][-1]["container"]
        self.logs.get_log_events.side_effect = [
            {"events": [{"timestamp": i * 1000, "message": "TimeoutException"} for i in range(1, 35)]},
            *[{"events": [], "nextBackwardToken": str(i)} for i in range(4)],
            {"events": [{"timestamp": 3000, "message": "unknown sensitive failure"}]},
        ]
        result = operations.error_logs(job)
        self.assertEqual(1, result["omitted_streams"])
        self.assertEqual(["1", "2", "2", "2", "2", "3"],
                         [c.kwargs["logStreamName"] for c in self.logs.get_log_events.call_args_list])
        first, second, third = result["attempt_logs"]
        self.assertTrue(first["truncated"])
        self.assertEqual(30, len(first["entries"]))
        self.assertEqual(operations.timestamp(5000), first["entries"][0]["time"])
        self.assertTrue(second["truncated"])
        self.assertEqual({"entries": [], "truncated": False}, third)

    def test_latest_success_and_log_projection(self):
        self.batch.list_jobs.side_effect = [
            {"jobSummaryList": [{"status": "FAILED"}], "nextToken": "cursor"},
            {"jobSummaryList": [JOB]},
            {"jobSummaryList": []}, {"jobSummaryList": []},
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

    def test_detail_summary_for_success_and_source_unavailable(self):
        job = dict(JOB, jobName="collect-detail-shard3", jobDefinition=ENV["DEFINITION_PREFIX"]+"detail-job:2",
                   jobQueue=ENV["DETAIL"])
        self.logs.get_log_events.return_value = {"events": [
            {"message": "Blocked after 0 cars: thebestcar detail request failed (AssetSourceHttpException) secret"},
            {"message": "Job 'collect-detail' completed: shard=3/7 hop=1 done=0 remaining=3596 blocked=true refreshed=0"},
        ]}
        row = operations.log_summary(job)["attempt_logs"][0]
        self.assertEqual(dict(shard=3, shards=7, hop=1, done=0, remaining=3596, blocked=True, refreshed=0,
                              reason="source_http_exception", source="thebestcar"), row["metrics"])
        self.assertNotIn("secret", str(row))
        self.assertNotIn("error_sample", row)

    def test_detail_gate_and_refresh_signals_are_distinct_and_redacted(self):
        for origin, reason in (("HTTP", "http_429"), ("GATE", "gate_429")):
            message = (f"Blocked after 0 cars: carmodoo:pocari detail origin={origin} status=429 "
                       "retryAfterPresent=false phase=REFRESH shard=2/7 hop=0 secret")
            self.assertEqual(operations.health.detail_signals(message), dict(
                source="carmodoo", reason=reason, retry_after_present=False, blocked_phase="refresh"))
        summary = ("Job 'collect-detail' completed: shard=2/7 hop=0 done=0 remaining=10 blocked=true refreshed=0 "
                   "deferred=10 postponed=0 outcome=PAUSED newBlocked=false refreshAttempted=3 refreshDeferred=2 refreshBlocked=true")
        self.assertEqual(operations.health.detail_signals(summary), dict(
            shard=2, shards=7, hop=0, done=0, remaining=10, blocked=True, refreshed=0, deferred=10,
            outcome="paused", postponed=0, newBlocked=False, refreshAttempted=3, refreshDeferred=2, refreshBlocked=True))
        self.assertEqual(operations.health.detail_signals(
            "thebestcar fallback paused origin=GATE status=403 retryAfterPresent=false"), {"fallback_reason": "gate_403"})

    def test_detail_round_latest_per_shard_not_sum_of_retries(self):
        jobs = [dict(JOB, jobName="collect-detail-shard0", jobDefinition=ENV["DEFINITION_PREFIX"]+"detail-job:2",
                     jobQueue=ENV["DETAIL"], createdAt=JOB["createdAt"]+i, jobId=str(i),
                     container={"logStreamName":str(i)}) for i in range(4)]
        self.batch.list_jobs.side_effect = [
            {"jobSummaryList": jobs[2:] + [dict(JOB,createdAt=1), JOB], "nextToken":"page2"},
            {"jobSummaryList": jobs[:2] + [dict(JOB,createdAt=1)]},
            {"jobSummaryList": jobs},
        ]
        self.batch.describe_jobs.return_value = {"jobs":list(reversed(jobs))}
        def log(**kwargs):
            i = int(kwargs["logStreamName"])
            return {"events":[{"message":"Blocked after 0 cars: carmodoo:sample detail response HTTP 403 secret"},
                              {"message":f"Job 'collect-detail' completed: shard={i%2}/2 hop={i//2} done=0 remaining={20-i} blocked=true refreshed=0"}]}
        self.logs.get_log_events.side_effect = log
        data = operations.health.recent_details(self.batch,self.logs,JOB,operations.kind_of,operations.log_streams)
        self.assertFalse(data["partial"])
        self.assertEqual(35, data["remaining_in_observed_shards"])
        self.assertEqual(4, data["blocked_jobs"])
        self.assertEqual(4, data["zero_processed_jobs"])
        self.assertEqual("page2", self.batch.list_jobs.call_args.kwargs["nextToken"])
        self.assertEqual([{"name": "AFTER_CREATED_AT", "values": [str(JOB["createdAt"] - 1)]}],
                         self.batch.list_jobs.call_args.kwargs["filters"])
        self.assertEqual(2,data["blocked_shards"])
        self.assertTrue(all(v["reason"]=="http_403" for v in data["latest_per_shard"]))
        self.assertNotIn("secret",str(data))
        self.batch.describe_jobs.return_value = {"jobs":jobs[:1]}
        self.assertTrue(operations.health.recent_details(self.batch,self.logs,JOB,operations.kind_of,operations.log_streams)["partial"])

    @patch.dict(os.environ, {"GEO_LOG_GROUP": "builds"})
    def test_geo_aggregate_paging_timing_and_redaction(self):
        self.builds.list_builds_for_project.return_value = {"ids":[]}
        self.logs.filter_log_events.side_effect = [
            {"events":[]},
            {"events":[{"timestamp":1000,"message":"BCAR Motors release has 20199 approved listings and 20199 ZIP viewers."},
                       {"timestamp":2000,"message":"Private GEO is current at 22888 listings and 20001 ZIP views."}],
             "nextToken":"continue"},
            {"events":[],"nextToken":"continue2"},
            {"events":[{"timestamp":5000,"message":"BCAR Motors release is current at 0 approved listings."},
                       {"timestamp":3000,"message":"BCAR Motors release has 0 approved listings and 0 ZIP viewers."},
                       {"timestamp":5000,"message":"Public approval review has 0 candidates."},
                       {"timestamp":5500,"message":"GEO active keys: 18 active, 5 with replacement characters, 6 missing details"},
                       {"timestamp":5550,"message":"GEO source gate: thebestcar pause status 403"},
                       {"timestamp":6000,"message":"GEO inventory counts: 12 active details, 10 with photo references, 9 matched, 8 valid"},
                       {"timestamp":7000,"message":"Additional exclusions: presentation=1, options=2, liens=3, report year=4."},
                       {"timestamp":8000,"message":"unrelated secret with number 12345678"}]},
        ]
        summary=operations.geo_status()["inventory"]
        self.assertEqual(0,summary["latest"]["published"]["count"])
        self.assertEqual(20199, summary["published_zero"]["prior_count"])
        self.assertEqual(operations.timestamp(3000),summary["published_zero"]["first_zero_in_window"])
        self.assertNotIn("prior_count",summary["candidates_zero"])
        self.assertEqual(9,summary["latest"]["matched_photos"]["count"])
        self.assertEqual(18,summary["latest"]["active_vehicles"]["count"])
        self.assertEqual(5,summary["latest"]["damaged_vehicle_numbers"]["count"])
        self.assertEqual(6,summary["latest"]["missing_details"]["count"])
        self.assertEqual(403,summary["latest"]["thebestcar_pause_status"]["count"])
        self.assertEqual(3,summary["latest"]["excluded_liens"]["count"])
        self.assertFalse(summary["truncated"])
        self.assertEqual("builds",self.logs.filter_log_events.call_args.kwargs["logGroupName"])
        self.assertEqual("continue2",self.logs.filter_log_events.call_args.kwargs["nextToken"])
        self.assertNotIn("secret",str(summary))

    @patch.dict(os.environ, {"GEO_LOG_GROUP":"builds"})
    def test_missing_or_partial_telemetry_is_not_zero_inventory(self):
        self.builds.list_builds_for_project.return_value={"ids":[]}
        self.logs.filter_log_events.return_value={"events":[], "nextToken":"cursor"}
        self.assertTrue(operations.geo_status()["inventory"]["truncated"])
        self.logs.filter_log_events.side_effect=RuntimeError("secret")
        self.assertEqual({"unavailable":True},operations.geo_status()["inventory"])
        self.assertEqual(-32602, rpc(message("tools/call",name="get_geo_status",arguments={"logGroupName":"other"}))["error"]["code"])

    def test_missing_counts_and_full_turnover_are_distinct(self):
        self.batch.list_jobs.return_value = {"jobSummaryList":[JOB]}
        line = "Draft scan completed: scanned=9000, unique=100, new=100, updated=0, deactivated=95 secret"
        self.logs.get_log_events.return_value = {"events":[{"message":line}]}
        data = operations.health.draft_history(self.batch,self.logs,operations.kind_of,operations.log_streams)
        self.assertTrue(data[0]["all_new"])
        self.assertEqual(95, data[0]["deactivated"])
        self.assertNotIn("secret",str(data))
        self.logs.get_log_events.return_value = {"events":[]}
        incomplete = operations.health.draft_history(self.batch,self.logs,operations.kind_of,operations.log_streams)
        self.assertFalse(incomplete[0]["complete"])
        self.assertNotIn("all_new",incomplete[0])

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

    def test_preview_is_read_only(self):
        with patch.object(operations, "check_window"):
            self.assertTrue(operations.call("preview_draft", {})["eligible_now"])
            self.db.get_item.return_value = {"Item": {"expires": {"N": "9999999999"}}}
            with self.assertRaises(operations.Rejected):
                operations.preview_draft()
        self.batch.submit_job.assert_not_called()
        self.db.transact_write_items.assert_not_called()

    @patch.object(operations, "check_window")
    def test_failed_draft_retry_is_scoped_locked_and_bound(self, _):
        args = {"request_id": ID, "job_id": ID}
        with patch.object(operations, "recent") as recent:
            for job in (JOB, dict(JOB, jobId="other", status="FAILED"), dict(JOB, jobQueue="other", status="FAILED")):
                recent.return_value = job
                with self.assertRaises(operations.Rejected):
                    operations.call("retry_failed_draft", args)
            self.batch.submit_job.assert_not_called()
            recent.return_value = dict(JOB, status="FAILED")
            operations.call("retry_failed_draft", args)
            self.assertEqual(3, len(self.db.transact_write_items.call_args.kwargs["TransactItems"]))
            self.db.get_item.return_value = {"Item": {"retryOf": {"S": ID}, "jobId": {"S": ID}}}
            self.assertTrue(operations.call("retry_failed_draft", args)["replayed"])
            with self.assertRaises(operations.Rejected):
                operations.run_draft(ID)
            self.batch.submit_job.assert_called_once()

    def test_cancel_only_recorded_pending_manual_jobs(self):
        args = {"request_id": ID, "job_id": ID}
        with self.assertRaises(operations.Rejected):
            operations.cancel_queued_draft(args)
        record = {"jobId": {"S": ID}, "expires": {"N": "9999999999"}}
        self.db.get_item.return_value = {"Item": record}
        for job in (dict(JOB, status="RUNNING"), dict(JOB, status="RUNNABLE", jobQueue="foreign"),
                    dict(JOB, jobName="assign-cars", status="SUBMITTED")):
            self.batch.describe_jobs.return_value = {"jobs": [job]}
            with self.assertRaises(operations.Rejected):
                operations.cancel_queued_draft(args)
        self.batch.cancel_job.assert_not_called()
        self.batch.describe_jobs.return_value = {"jobs": [dict(JOB, status="RUNNABLE")]}
        self.assertTrue(operations.call("cancel_queued_draft", args)["check_status"])
        record["cancelRequested"] = {"N": "1"}
        self.assertTrue(operations.cancel_queued_draft(args)["replayed"])
        self.batch.cancel_job.assert_called_once()
        self.batch.terminate_job.assert_not_called()


@patch.dict(os.environ, ENV, COST_FUNCTION="cost", BILLING_ACCOUNT="local", COST_PROJECT="bcar",
            CACHE_TABLE="cache", AGENT_FUNCTIONS='{"staff":"staff"}', CARS_TABLE="cars", ASSETS_TABLE="refs")
class FinanceTests(unittest.TestCase):
    @patch.object(operations, "read_groups",return_value={"billing"})
    @patch.object(operations, "call")
    def test_billing_separate_from_operators(self, call, groups):
        groups.return_value = set()
        for privileged in [False, True]:
            r = rpc(message("tools/call", name="get_cost_summary"), privileged)
            self.assertIn("error", r)
        groups.return_value = {"billing"}
        def finance(body):
            req = event(body)
            req["requestContext"]["authorizer"]["jwt"]["claims"]["cognito:groups"] = ["billing"]
            return json.loads(server.handler(req, None)["body"])
        tools = finance(message("tools/list"))["result"]["tools"]
        self.assertEqual(server.AGENT_READS | {"get_cost_summary", "get_resource_status"}, {t["name"] for t in tools})
        self.assertIn("error", finance(message("tools/call", name="get_cost_summary", arguments={"account": "other"})))
        for name in server.WRITES:
            for allowed in (False, True):
                self.assertIn("error", rpc(message("tools/call", name=name, arguments={"request_id": ID}), allowed))
        call.assert_not_called()
        call.return_value = {"cached": True}
        self.assertTrue(finance(message("tools/call", name="get_cost_summary"))["result"]["structuredContent"]["cached"])

    def test_month_boundary_pagination_tag_cache_and_missing_days(self):
        import billing
        db, ce = Mock(), Mock()
        db.get_item.return_value = {}
        def page(date, amount):
            return {"ResultsByTime": [{"TimePeriod": {"Start": date}, "Estimated": True, "Groups": [
                {"Keys": ["AWS Batch"], "Metrics": {"UnblendedCost": {"Unit": "USD", "Amount": amount}}}]}]}
        ce.list_cost_allocation_tags.return_value = {"CostAllocationTags":[]}
        ce.get_cost_and_usage.side_effect = [dict(page("2027-01-01", "0.2"), NextPageToken="more"),
                                            page("2027-01-01", "0.1")]
        now = int(datetime.fromisoformat("2027-01-01T00:10:00+00:00").timestamp())
        result = billing.snapshot(db, ce, now)
        self.assertEqual("0.3", result["current_month"]["total_usd"])
        self.assertIsNone(result["previous_month"]["total_usd"])
        self.assertTrue(result["current_month"]["estimated"])
        params = ce.get_cost_and_usage.call_args.kwargs
        self.assertEqual({"Start": "2026-12-01", "End": "2027-01-02"}, params["TimePeriod"])
        self.assertEqual("Project", params["Filter"]["And"][1]["Tags"]["Key"])
        self.assertEqual("more", params["NextPageToken"])
        db.get_item.return_value = {"Item": db.put_item.call_args.kwargs["Item"]}
        self.assertTrue(billing.snapshot(db, ce, now)["cached"])
        self.assertEqual(2, ce.get_cost_and_usage.call_count)

    def test_no_tag_results_and_partial_responses_never_look_like_zero(self):
        import billing
        ce = Mock()
        ce.get_cost_and_usage.return_value = {"ResultsByTime": []}
        today = datetime.now().date()
        self.assertIsNone(billing.query(ce, today, "local", "bcar")["current_month"]["total_usd"])
        ce.get_cost_and_usage.return_value["NextPageToken"] = "again"
        with self.assertRaises(ValueError):
            billing.query(ce, today, "local", "bcar")

    @patch.object(operations, "client")
    def test_resource_projection(self, client):
        aws = client.return_value
        aws.describe_table.return_value = {"Table": {"TableStatus": "ACTIVE", "ItemCount": 2, "TableSizeBytes": 320}}
        aws.get_metric_data.return_value = {"MetricDataResults": [
            {"Id": "m0", "StatusCode": "Complete", "Values": [10, 15]},
            {"Id": "m1", "StatusCode": "PartialData", "Values": [8]}]}
        aws.get_function_configuration.return_value = {"State": "Active", "Environment": {"k": "hidden"}}
        result = operations.call("get_resource_status", {})
        self.assertNotIn("hidden", str(result))
        self.assertEqual(25, result["tables"]["cars"]["ConsumedReadCapacityUnits"]["sum"])
        self.assertIsNone(result["tables"]["cars"]["ConsumedWriteCapacityUnits"])

    def test_day_without_cost_groups_prevents_misleading_total(self):
        import billing
        ce = Mock()
        ce.get_cost_and_usage.return_value = {"ResultsByTime": [
            {"TimePeriod": {"Start": "2027-02-01"}, "Estimated": True, "Groups": []},
            {"TimePeriod": {"Start": "2027-02-02"}, "Estimated": True, "Groups": [
                {"Keys": ["AWS Batch"], "Metrics": {"UnblendedCost": {"Unit": "USD", "Amount": "12"}}}]}]}
        result = billing.query(ce, datetime(2027, 2, 2).date(), "local", "bcar")["current_month"]
        self.assertEqual(["2027-02-01"], result["missing_dates"])
        self.assertTrue(result["matched"])
        self.assertIsNone(result["total_usd"])
        self.assertEqual("12", result["by_service_usd"]["AWS Batch"])

    def test_concurrent_cost_requests_do_not_fan_out(self):
        import billing
        db, ce = Mock(), Mock()
        db.get_item.return_value = {}
        db.exceptions.ConditionalCheckFailedException = RuntimeError
        db.put_item.side_effect = RuntimeError()
        result = billing.snapshot(db, ce, 1777777777)
        self.assertEqual("cost_snapshot_busy", result["error"])
        ce.get_cost_and_usage.assert_not_called()

    @patch.object(operations, "client")
    def test_cost_function_called_without_parameters_and_internal_failure_hidden(self, client):
        aws = client.return_value
        aws.invoke.return_value = {"FunctionError": "internal detail"}
        with self.assertRaisesRegex(operations.Rejected, "^Cost Explorer unavailable"):
            operations.cost_summary()
        aws.invoke.assert_called_once_with(FunctionName="cost", InvocationType="RequestResponse", Payload=b"{}")
        payload = Mock()
        payload.read.return_value = b'{"scope":"linked_account_project_tag","current_month":{},"previous_month":{}}'
        aws.invoke.return_value = {"Payload": payload}
        self.assertEqual({}, operations.cost_summary()["current_month"])

    @patch.dict(os.environ, OPS_POOL="pool")
    @patch.object(operations, "client")
    @patch.object(operations, "call")
    def test_current_membership_required_for_overview_and_direct_reads(self, call, client):
        def read(name):
            request = event(message("tools/call", name=name))
            request["requestContext"]["authorizer"]["jwt"]["claims"].update({
                "sub": "private-subject", "username": "private-login", "cognito:groups": "[billing]"})
            return json.loads(server.handler(request,None)["body"])
        def fake(name, args):
            return {"get_geo_status": {"collection": {"status": "SUCCEEDED"}},
                    "get_cost_summary": {"current_month": {"daily": [], "reported_usd": "1.5"}},
                    "get_resource_status": {"tables": {}}}[name]
        call.side_effect = fake
        lookup = client.return_value.admin_list_groups_for_user
        lookup.return_value = {"Groups": []}
        denied = read("get_geo_status")["result"]["structuredContent"]
        self.assertNotIn("aws", denied)
        self.assertNotIn("private-", str(denied))
        self.assertIn("error", read("get_cost_summary"))
        call.assert_called_once_with("get_geo_status", {})
        lookup.return_value = {"Groups": [{"GroupName": "billing"}]}
        data = read("get_geo_status")["result"]["structuredContent"]
        self.assertEqual({"reported_usd":"1.5"}, data["aws"]["cost"]["current_month"])
        self.assertEqual({"tables":{}}, data["aws"]["resources"])
        self.assertFalse(read("get_cost_summary")["result"]["isError"])
        lookup.side_effect = RuntimeError("sensitive")
        self.assertIn("error", read("get_cost_summary"))
        self.assertNotIn("aws", read("get_geo_status")["result"]["structuredContent"])

    @patch.object(operations, "call")
    def test_agent_and_operator_overview_do_not_include_financials(self, call):
        call.return_value = {"approval": None}
        for agent, billing in ((True,True),(False,False)):
            r = server.rpc(message("tools/call",name="get_geo_status"), True,agent=agent,billing=billing)
            data = json.loads(r["body"])["result"]["structuredContent"]
            self.assertNotIn("aws", data)
            self.assertEqual(not agent, "access" in data)
        self.assertEqual(2,call.call_count)

    @patch.object(operations, "call")
    def test_account_view_requires_both_live_groups_including_in_overview(self, call):
        call.side_effect = lambda name,args: {"name": name}
        for billing, account, agent, permitted in ((False,True,False,False),(True,False,False,False),
                                                    (True,True,True,False),(True,True,False,True)):
            def send(name):
                response = server.rpc(message("tools/call", name=name), True, billing=billing,
                                      account_view=account, agent=agent)
                return json.loads(response["body"])
            self.assertEqual(permitted, "result" in send("get_account_cost_summary"))
            overview = send("get_geo_status")["result"]["structuredContent"]
            self.assertEqual(permitted, "account_cost" in overview.get("aws", {}))
        self.assertIn("error", json.loads(server.rpc(message("tools/call", name="get_account_cost_summary",
                      arguments={"account":"other"}), True, billing=True, account_view=True)["body"]))

    def test_account_snapshot_separate_cache_and_no_cross_account_filter(self):
        import billing
        db, ce = Mock(), Mock()
        db.get_item.return_value = {}
        ce.get_cost_and_usage.return_value = {"ResultsByTime": []}
        ce.list_cost_allocation_tags.return_value = {"CostAllocationTags":[{"TagKey":"Project","Status":"Inactive"}]}
        project = billing.snapshot(db,ce,1777777777)
        project_key = db.get_item.call_args.kwargs["Key"]
        self.assertEqual("Inactive", project["project_tag_status"])
        account = billing.snapshot(db,ce,1777777777,account_view=True)
        self.assertNotEqual(project_key,db.get_item.call_args.kwargs["Key"])
        self.assertEqual("linked_account",account["scope"])
        self.assertEqual({"Dimensions":{"Key":"LINKED_ACCOUNT","Values":["local"]}},
                         ce.get_cost_and_usage.call_args.kwargs["Filter"])
        ce.list_cost_allocation_tags.assert_called_once_with(TagKeys=["Project"])
        self.assertEqual("invalid_scope",billing.handler({"account":"other"},None)["error"])
        with patch.dict(os.environ,COST_PROJECT=""):
            with self.assertRaises(ValueError):
                billing.snapshot(db,ce,1777777777)
        ce.list_cost_allocation_tags.side_effect = RuntimeError("hidden")
        self.assertEqual("unknown",billing.project_tag_status(ce))

    @patch.object(operations, "client")
    def test_reject_wrong_projection_during_rolling_updates(self, client):
        payload = Mock()
        client.return_value.invoke.return_value = {"Payload":payload}
        payload.read.return_value = b'{"scope":"linked_account","current_month":{},"previous_month":{}}'
        with self.assertRaises(operations.Rejected):
            operations.cost_summary()
        self.assertEqual("linked_account",operations.call("get_account_cost_summary",{})["scope"])
        self.assertEqual(b'{"scope":"account"}',client.return_value.invoke.call_args.kwargs["Payload"])


@patch.dict(os.environ, {**ENV, "CARS_TABLE": "cars"})
class OptionTraceTests(unittest.TestCase):
    pid = "v" + "b" * 21
    tool = "get_vehicle_option_trace"
    html = (f'<link rel="canonical" href="https://chakeycatch.com/cars/{pid}/">'
            '<dt>자동차등록번호</dt><dd>99가1234</dd><dt>제시신고번호</dt><dd>12345</dd>'
            '<div id="vehicle-options"><ul class="vehicle-options"><li>A &amp; B</li><li>열선</li></ul></div>')

    def request(self, **extra):
        return message("tools/call", name=self.tool, arguments={"listing_id": self.pid, **extra})

    @patch.object(operations, "client")
    def test_default_access_and_lookup_overrides_denied(self, client):
        self.assertIn("error", rpc(self.request()))
        for args in [{"listing_id": "../x"}, {"listing_id": "99가1234"}, {"url": "https://example.org"},
                     {"table": "other"}, {"listing_id": self.pid + "/"}]:
            self.assertIn("error", rpc(self.request(**args), True))
        self.assertNotIn(self.tool, server.AGENT_READS | server.BILLING_READS)
        spec = next(t for t in rpc(message("tools/list"), True)["result"]["tools"] if t["name"] == self.tool)
        self.assertTrue(spec["annotations"]["readOnlyHint"])
        client.assert_not_called()

    @patch.dict(os.environ, OPS_POOL="pool")
    @patch("option_trace.first_car_picks", return_value={"listings": {pid: {"status": "compared"}}})
    @patch.object(operations, "client")
    @patch.object(operations, "call", return_value={"status": "compared"})
    def test_option_reader_has_one_extra_read_and_live_revocation(self, call, client, picks):
        def send(payload):
            request = event(payload)
            request["requestContext"]["authorizer"]["jwt"]["claims"].update(
                username="private", sub="subject", **{"cognito:groups": "[option-readers]"})
            return json.loads(server.handler(request, None)["body"])

        lookup = client.return_value.admin_list_groups_for_user
        lookup.return_value = {"Groups": [{"GroupName": "option-readers"}]}
        names = {t["name"] for t in send(message("tools/list"))["result"]["tools"]}
        self.assertEqual(server.AGENT_READS | {self.tool}, names)
        for other in server.WRITES | {"preview_draft", "get_resource_status", "get_cost_summary"}:
            self.assertIn("error", send(message("tools/call", name=other)))
        call.assert_not_called()
        self.assertIn("result", send(self.request()))
        geo = message("tools/call", name="get_geo_status")
        result = send(geo)["result"]["structuredContent"]
        self.assertEqual(picks.return_value, result["first_car_options"])
        self.assertNotIn("aws", result)
        lookup.return_value = {"Groups": [{"GroupName": "billing"}, {"GroupName": "billing-account"}]}
        self.assertIn("error", send(self.request()))
        self.assertNotIn("first_car_options", send(geo)["result"]["structuredContent"])
        lookup.side_effect = RuntimeError("membership unknown")
        self.assertIn("error", send(self.request()))
        self.assertNotIn("first_car_options", send(geo)["result"]["structuredContent"])
        picks.assert_called_once()

    @patch("option_trace.first_car_picks")
    def test_agents_never_receive_option_reads(self, picks):
        def send(payload):
            return json.loads(server.rpc(payload, True, agent=True, option_reader=True)["body"])
        self.assertIn("error", send(self.request()))
        with patch.object(operations, "call", return_value={}):
            data = send(message("tools/call", name="get_geo_status"))["result"]["structuredContent"]
        self.assertNotIn("first_car_options", data)
        picks.assert_not_called()

    @patch("option_trace.compare")
    @patch("option_trace._read")
    def test_homepage_bounded_validated_ids_and_individual_failure(self, read, compare):
        import option_trace
        ids = ["v" + str(i) * 21 for i in range(7)]
        def page(keys):
            return "".join(f'<article class="card" data-pick="first-car" data-car="{key}">' for key in keys)
        for invalid in ([], ids, ids[:1] * 2, ["../nonpublic"]):
            read.return_value = page(invalid)
            self.assertEqual("picks_unavailable", option_trace.first_car_picks(None, "cars")["status"])
        compare.assert_not_called()
        def single(key, db, table):
            if key == ids[0]:
                raise RuntimeError("private")
            return {"status": "compared"}
        compare.side_effect = single
        read.return_value = page(ids[:6])
        listings = option_trace.first_car_picks(None, "cars")["listings"]
        read.assert_called_with("/")
        self.assertEqual(ids[:6], list(listings))
        self.assertEqual({"status": "unavailable"}, listings[ids[0]])
        self.assertEqual(5, sum(x["status"] == "compared" for x in listings.values()))
        self.assertNotIn("private", str(listings))

    @patch("option_trace.public_page", return_value=html)
    @patch.object(operations, "client")
    def test_same_filing_only_no_raw_fields_or_legacy_source_guess(self, client, page):
        db = client.return_value
        detail = {"presentationNumber": {"S": "12345"}, "sourceKey": {"S": "carmodoo:original"},
                  "options": {"L": [{"S": "A & B"}, {"S": " 열선 "}, {"S": "열선"}]}}
        item = {"isActive": {"BOOL": True}, "detail": {"M": detail}}
        db.get_item.return_value = {"Item": item}

        def read():
            reply = rpc(self.request(), True)["result"]
            self.assertFalse(reply["isError"])
            for raw in ["99가1234", "12345", "A & B", "열선", "original", "mirror", "비공개"]:
                self.assertNotIn(raw, json.dumps(reply, ensure_ascii=False))
            return reply["structuredContent"]

        result = read()
        self.assertTrue(result["same_ordered_options"])
        self.assertEqual("unknown", result["option_source"])
        self.assertEqual("unknown", result["detail_source"])
        self.assertEqual(3, result["stored_count"])
        self.assertEqual(2, result["unique_count"])
        req = db.get_item.call_args.kwargs
        self.assertEqual("cars", req["TableName"])
        self.assertEqual({"carNumber": {"S": "99가1234"}}, req["Key"])
        self.assertNotIn("seller", req["ProjectionExpression"])
        detail["optionEvidence"] = {"M": {"source": {"S": "thebestcar"}, "checked": {"N": "3"}, "unchecked": {"N": "0"}}}
        detail["options"]["L"] = [{"S": "비공개"}]
        result = read()
        self.assertEqual("thebestcar", result["option_source"])
        self.assertTrue(result["all_icons_checked"])
        self.assertFalse(result["same_ordered_options"])
        self.assertEqual((1, 2), (result["only_stored"], result["only_public"]))
        detail["options"]["L"] = []
        self.assertEqual({"status": "stored_options_unavailable"}, read())
        detail["presentationNumber"] = {"S": "67890"}
        self.assertEqual({"status": "current_listing_unconfirmed"}, read())
        detail["presentationNumber"] = {"S": "12345"}
        item["isActive"] = {"BOOL": False}
        self.assertEqual({"status": "current_listing_unconfirmed"}, read())

    @patch("option_trace.public_page")
    @patch.object(operations, "client")
    def test_pending_options_are_withheld_not_an_empty_source(self, client, page):
        db = client.return_value
        db.get_item.return_value = {"Item": {"isActive": {"BOOL": True}, "detail": {"M": {
            "presentationNumber": {"S": "12345"}, "options": {"L": [{"S": "A"}]}
        }}}}
        page.return_value = self.html.replace(
            '<ul class="vehicle-options"><li>A &amp; B</li><li>열선</li></ul>',
            '<p class="option-review" data-option-review="pending"><strong>검수 필요</strong>안내</p>')
        result = rpc(self.request(), True)["result"]["structuredContent"]
        self.assertEqual("review_required", result["status"])
        self.assertEqual((1, 0, None), (result["stored_count"], result["public_count"], result["same_ordered_options"]))
        page.return_value += '<div id="vehicle-options"><ul class="vehicle-options"><li>A</li></ul></div>'
        self.assertEqual("public_detail_unavailable", rpc(self.request(), True)["result"]["structuredContent"]["status"])
        db.get_item.assert_called_once()

    @patch("option_trace.HTTPSConnection")
    @patch.object(operations, "client")
    def test_redirect_ambiguous_or_wrong_page_never_reads_dynamo(self, client, https):
        response = https.return_value.getresponse.return_value
        response.status = 302
        self.assertEqual("public_detail_unavailable", rpc(self.request(), True)["result"]["structuredContent"]["status"])
        https.assert_called_once_with("chakeycatch.com", timeout=4)
        response.read.assert_not_called()
        response.status = 200
        response.headers.get_content_type.return_value = "text/html"
        for page in (self.html * 2, self.html.replace(self.pid, "other"), self.html.replace("99가1234", "bad"),
                     self.html.replace("12345", ""), self.html.replace("vehicle-options", "unknown")):
            response.read.return_value = page.encode()
            self.assertEqual("public_detail_unavailable", rpc(self.request(), True)["result"]["structuredContent"]["status"])
        client.return_value.get_item.assert_not_called()
