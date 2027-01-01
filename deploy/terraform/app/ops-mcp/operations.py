"""Allowlisted BCAR operations. No caller-supplied AWS names or log messages."""
import json
import os
import health
import option_trace
import re
import time
from collections import deque
from datetime import datetime, timedelta, timezone

KST = timezone(timedelta(hours=9))
END = {"SUCCEEDED", "FAILED"}
KINDS = {
    "collect-draft": ("MAIN", "job"),
    "collect-detail": ("DETAIL", "detail-job"),
    "assign-cars": ("MAIN", "job"),
    "sync-upload": ("UPLOAD", "sync-upload-job"),
    "asset-incremental": ("MAIN", "asset-incremental-job"),
    "asset-report-incremental": ("MAIN", "asset-report-incremental-job"),
}
ERRORS = {
    "OutOfMemoryError": "heap_exhausted",
    "Crc32MismatchException": "checksum_error",
    "Draft scan checksum mismatch": "checksum_retry",
    "ConditionalCheckFailedException": "conditional_write",
    "AccessDeniedException": "access_denied",
    "TimeoutException": "timeout",
    "ERR_CERT_DATE_INVALID": "certificate_date",
    "ERR_CERT_COMMON_NAME_INVALID": "certificate_name",
    "ERR_CERT_AUTHORITY_INVALID": "certificate_authority",
    "ERR_SSL_PROTOCOL_ERROR": "ssl_protocol",
    "무료 등록 한도 소진": "upload_quota_exhausted",
    "Unknown --user": "unknown_user",
    "ERR_NAME_NOT_RESOLVED": "dns_failure",
    "ERR_CONNECTION_REFUSED": "connection_refused",
    "ERR_CONNECTION_RESET": "connection_reset",
    "ERR_CONNECTION_TIMED_OUT": "connection_timeout",
    "ERR_TOO_MANY_REDIRECTS": "redirect_loop",
    "ERR_TIMED_OUT": "network_timeout",
    "ERR_EMPTY_RESPONSE": "empty_response",
    "ERR_ABORTED": "navigation_aborted",
    "ERR_HTTP2_PROTOCOL_ERROR": "http2_protocol",
    "ERR_NETWORK_CHANGED": "network_changed",
    "ERR_CONNECTION_CLOSED": "connection_closed",
    "ERR_FAILED": "navigation_failure",
    "ERR_INVALID_RESPONSE": "invalid_response",
    "ERR_INTERNET_DISCONNECTED": "internet_disconnected",
    "ERR_ADDRESS_UNREACHABLE": "address_unreachable",
    "TimeoutError": "playwright_timeout",
    "strict mode violation": "selector_ambiguous",
    "Target page, context or browser has been closed": "browser_closed",
    "Expected a non-empty vehicle list page": "empty_source_page",
    "Empty draft snapshot": "empty_snapshot",
}
METRICS = re.compile(r"\b(pages|retries|scanned|unique|new|updated|deactivated|conflicts|collected|changed|done|remaining|assigned|released)=(\d{1,9})\b")

# Only project verbatim spans with known formats. Even ERROR lines and exception
# messages may contain form data, account IDs, plates, URLs or credentials.
ERROR_SPAN = re.compile(
    "|".join(map(re.escape, ERRORS)) + "|"
    r"Job '(?:" + "|".join(map(re.escape, KINDS)) + r")' failed:|Sync failed for|업로드 실패|"
    r"남은 [0-9]{1,6}대는 건너뛴다|"
    r"onSite=[0-9]{1,6} removed=[0-9]{1,6} released=[0-9]{1,6} uploaded=[0-9]{1,6} failed=[0-9]{1,6}\b|"
    r"Caused by:|Java heap space|GC overhead limit exceeded|"
    r"(?:java\.lang\.)?(?:IllegalStateException|IllegalArgumentException|NullPointerException)|"
    r"PlaywrightException|TargetClosedError|Timeout [0-9]{1,6}ms exceeded|"
    r"Execution context was destroyed|Navigation to|is interrupted by another navigation|"
    r"Element is not attached to the DOM|element is not visible|element is not stable|"
    r"intercepts pointer events|waiting for locator|waiting for selector|waiting for navigation|"
    r"#_carManagement > table|#fallr-button-confirmButton2|/membership/login|/my/car_product/new|"
    r"/my/car_post/new|/my/car\b|"
    r"ThrottlingException|ResourceNotFoundException|ProvisionedThroughputExceededException|"
    r"SdkClientException|SocketTimeoutException|ConnectException|UnknownHostException|"
    r"SSLHandshakeException|Connection reset|Connection refused|Read timed out|"
    r"HTTP [45][0-9]{2}\b|Status Code: [45][0-9]{2}\b|"
    r"(?:TargetAdminLogin|SyncUploadedCars|UploadCar|SyncUploadJob|CollectDraftJob|"
    r"CollectDetailJob|AssignCarsJob|JobRunner|DynamoDbCarRepository)\.kt:[0-9]{1,5}\b"
)


class Rejected(Exception):
    """Only constant, non-sensitive messages may be returned to the client."""


def timestamp(ms):
    return datetime.fromtimestamp(ms / 1000, KST).isoformat(timespec="seconds") if ms else None


def kind_of(job):
    name = job["jobName"]
    for kind, (queue, definition) in KINDS.items():
        if name != kind and not (kind in ("collect-detail", "sync-upload") and name.startswith(kind + "-")):
            continue
        prefix = os.environ["DEFINITION_PREFIX"] + definition + ":"
        if job["jobQueue"] == os.environ[queue] and job["jobDefinition"].startswith(prefix):
            return kind
    raise Rejected("Job outside BCAR scope or not found.")


def summary(job):
    return {
        "job_id": job["jobId"], "kind": kind_of(job), "status": job["status"],
        "created": timestamp(job.get("createdAt")), "started": timestamp(job.get("startedAt")),
        "stopped": timestamp(job.get("stoppedAt")), "finished_attempts": len(job.get("attempts", [])),
    }


def client(service, *, submit=False):
    import boto3
    from botocore.config import Config
    return boto3.client(service, config=Config(
        connect_timeout=2, read_timeout=20 if service == "lambda" and submit else 4, retries={"total_max_attempts": 1 if submit else 2},
    ))


def describe(batch, job_id):
    jobs = batch.describe_jobs(jobs=[job_id])["jobs"]
    if not jobs:
        raise Rejected("Job outside BCAR scope or not found.")
    kind_of(jobs[0])
    return jobs[0]


def recent(batch, kind, success_only=False):
    queue = os.environ[KINDS[kind][0]]
    if kind == "sync-upload":
        # A JOB_NAME wildcard can bury today's work behind days of results
        # from other accounts. Use the dedicated queue's time filter instead.
        candidates = []
        now = int(time.time() * 1000)
        for days in (1, 14):
            cutoff = str(now - days * 86_400_000)
            query = dict(jobQueue=queue, filters=[{"name": "AFTER_CREATED_AT", "values": [cutoff]}],
                         maxResults=100)
            for _ in range(12):
                page = batch.list_jobs(**query)
                candidates.extend(j for j in page["jobSummaryList"]
                                  if (j["jobName"] == kind or j["jobName"].startswith(kind + "-"))
                                  and (not success_only or j["status"] == "SUCCEEDED"))
                if not page.get("nextToken"):
                    break
                query["nextToken"] = page["nextToken"]
            if candidates:
                break
        if not candidates:
            raise Rejected("No matching sync job in recent history.")
        job = describe(batch, max(candidates, key=lambda j: j["createdAt"])["jobId"])
        if kind_of(job) != kind:
            raise Rejected("Unexpected job type.")
        return job
    pattern = kind + ("-*" if kind == "collect-detail" else "")
    args = {"jobQueue": queue, "filters": [{"name": "JOB_NAME", "values": [pattern]}], "maxResults": 100}
    # Filtered ListJobs is newest-first. Never scan an unbounded account history.
    for _ in range(5):
        page = batch.list_jobs(**args)
        for item in page["jobSummaryList"]:
            if not success_only or item["status"] == "SUCCEEDED":
                job = describe(batch, item["jobId"])
                if kind_of(job) != kind:
                    raise Rejected("Unexpected job type.")
                return job
        if not page.get("nextToken"):
            break
        args["nextToken"] = page["nextToken"]
    raise Rejected("No matching job in recent history.")


def log_streams(job):
    containers = [a.get("container", {}) for a in job.get("attempts", [])] + [job["container"]]
    return list(dict.fromkeys(c["logStreamName"] for c in containers if c.get("logStreamName")))


def project_line(event, line):
    spans = ERROR_SPAN.findall(line)
    if spans:
        return {"time": timestamp(event["timestamp"]), "fragments": spans[:8],
                "more_fragments": len(spans) > 8}


def error_excerpts(logs, stream):
    # Read from the failure end. GetLogEvents returns each page in chronological
    # order even when paging backwards. Empty pages can still advance the cursor.
    args = dict(logGroupName=os.environ["LOG_GROUP"], logStreamName=stream, startFromHead=False, limit=250)
    entries = []
    for _ in range(4):
        page = logs.get_log_events(**args)
        for event in reversed(page["events"]):
            for line in reversed(event["message"].splitlines()):
                entry = project_line(event, line)
                if not entry:
                    continue
                if len(entries) == 30:
                    return {"entries": entries[::-1], "truncated": True}
                entries.append(entry)
        token = page.get("nextBackwardToken")
        if not token or token == args.get("nextToken"):
            return {"entries": entries[::-1], "truncated": False}
        args["nextToken"] = token
    return {"entries": entries[::-1], "truncated": True}


def error_logs(job):
    if job["status"] != "FAILED":
        raise Rejected("Only failed jobs have error excerpts.")
    streams = log_streams(job)
    logs = client("logs")
    return {**summary(job), "omitted_streams": max(0, len(streams) - 3),
            "attempt_logs": [error_excerpts(logs, stream) for stream in streams[-3:]]}


def log_summary(job):
    logs = client("logs")
    result = []
    for stream in log_streams(job)[-3:]:
        data = {"source_pages": 0, "errors": {}, "metrics": {}, "truncated": True}
        # Keep a small sample in the summary for clients with cached tool lists.
        # Project the pages already fetched; do not make a second CloudWatch pass.
        sample = deque(maxlen=12)
        args = {"logGroupName": os.environ["LOG_GROUP"], "logStreamName": stream, "startFromHead": True}
        for _ in range(4):
            page = logs.get_log_events(**args)
            for event in page["events"]:
                message = event["message"]
                if job["jobName"].startswith("collect-detail"):
                    data["metrics"].update(health.detail_signals(message))
                if job["status"] == "FAILED":
                    for line in message.splitlines():
                        entry = project_line(event, line)
                        if entry:
                            sample.append(entry)
                if re.search(r"CollectDraftCarList .*?\b\d+ end\s*$", message):
                    data["source_pages"] += 1
                for marker, label in ERRORS.items():
                    if marker in message:
                        data["errors"][label] = data["errors"].get(label, 0) + 1
                        if job["status"] == "FAILED":
                            data.setdefault("matched_markers", {})[label] = marker
                if job["jobName"].startswith("sync-upload") and (
                        "Job 'sync-upload' failed:" in message or "Job 'sync-upload' completed:" in message):
                    data["metrics"].update({key: int(value) for key, value in re.findall(
                        r"\b(onSite|removed|released|uploaded|failed)=([0-9]{1,6})\b", message)})
                if any(label in message for label in (
                    "Draft scan completed:", "Draft writes completed:", "Drafts reconciled:",
                    "Job 'collect-detail' completed:", "Job 'assign-cars' completed:",
                )):
                    data["metrics"].update({name: int(value) for name, value in METRICS.findall(message)})
            token = page.get("nextForwardToken")
            if not token or token == args.get("nextToken"):
                data["truncated"] = False
                break
            args["nextToken"] = token
        if sample:
            data["error_sample"] = list(sample)
        result.append(data)
    return {**summary(job), "attempt_logs": result}


def geo_status():
    builds = client("codebuild")
    result = {}
    for kind, key in [("collection", "GEO_COLLECTION"), ("approval", "GEO_APPROVAL")]:
        project = os.environ[key]
        ids = builds.list_builds_for_project(projectName=project)["ids"][:1]
        result[kind] = None
        if ids:
            build = builds.batch_get_builds(ids=ids)["builds"][0]
            if build["projectName"] != project:
                raise Rejected("Unexpected project.")
            result[kind] = {
                "status": build["buildStatus"], "phase": build.get("currentPhase"),
                "number": build["buildNumber"], "started": build["startTime"].astimezone(KST).isoformat(),
            }
    if os.environ.get("GEO_LOG_GROUP"):
        try:
            result["inventory"] = health.geo_counts(client("logs"))
        except Exception as exc:
            print("inventory summary unavailable", type(exc).__name__)
            result["inventory"] = {"unavailable": True}
    return result


def check_window(now):
    # Mirrors the deployed Asia/Seoul schedule.
    local = datetime.fromtimestamp(now, KST)
    if local.weekday() != 6:
        minutes = local.hour * 60 + local.minute
        if any(-15 <= hour * 60 - minutes <= 50 for hour in map(int, os.environ["SCHEDULE_HOURS"].split(","))):
            raise Rejected("Too close to a scheduled collection.")


def ensure_idle(batch):
    for name in ("MAIN", "DETAIL", "UPLOAD"):
        for status in ("RUNNING", "STARTING", "RUNNABLE", "PENDING", "SUBMITTED"):
            page = batch.list_jobs(jobQueue=os.environ[name], jobStatus=status, maxResults=100)
            if page.get("nextToken") or any(
                j["jobName"].startswith(("collect-draft", "collect-detail", "assign-cars", "sync-upload"))
                for j in page["jobSummaryList"]
            ):
                raise Rejected("Pipeline active or queue state uncertain.")


def read_groups(claims):
    # Do not wait for token refresh to grant or revoke group-based read access.
    # API Gateway has verified this Cognito access token and its issuer.
    username = claims.get("username")
    if not username or not claims.get("sub"):
        return set()
    try:
        page = client("cognito-idp").admin_list_groups_for_user(
            UserPoolId=os.environ["OPS_POOL"], Username=username, Limit=60)
        return {group["GroupName"] for group in page["Groups"]} & {"billing", "billing-account", "option-readers"}
    except Exception as exc:
        print("read membership unavailable", type(exc).__name__)
        return set()


def cost_summary(*, account_view=False):
    result = client("lambda", submit=True).invoke(
        FunctionName=os.environ["COST_FUNCTION"], InvocationType="RequestResponse",
        Payload=b'{"scope":"account"}' if account_view else b"{}")
    if not result.get("FunctionError"):
        data = json.loads(result["Payload"].read())
        if data.get("error") == "cost_snapshot_busy":
            raise Rejected("Cost snapshot pending. Try again in one minute.")
        expected = "linked_account" if account_view else "linked_account_project_tag"
        if data.get("scope") == expected and "current_month" in data and "previous_month" in data:
            return data
    raise Rejected("Cost Explorer unavailable. Check access and cost allocation tags.")


def resource_status():
    db = client("dynamodb")
    end = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    start = end - timedelta(days=1)
    tables, metrics, fields = {}, [], {}
    for alias in ("cars", "assets"):
        table = os.environ[alias.upper() + "_TABLE"]
        meta = db.describe_table(TableName=table)["Table"]
        tables[alias] = {"state": meta["TableStatus"], "bytes_approx": meta["TableSizeBytes"],
                         "items_approx": meta["ItemCount"]}
        for name in ("ConsumedReadCapacityUnits", "ConsumedWriteCapacityUnits", "ReadThrottleEvents", "WriteThrottleEvents"):
            mid = f"m{len(metrics)}"
            fields[mid] = alias, name
            tables[alias][name] = None
            metrics.append({"Id": mid, "MetricStat": {"Metric": {
                "Namespace": "AWS/DynamoDB", "MetricName": name,
                "Dimensions": [{"Name": "TableName", "Value": table}]}, "Period": 3600, "Stat": "Sum"}})
    usage = client("cloudwatch").get_metric_data(MetricDataQueries=metrics, StartTime=start, EndTime=end)
    for row in usage["MetricDataResults"]:
        alias, name = fields[row["Id"]]
        if row["StatusCode"] == "Complete" and row["Values"] and not usage.get("NextToken"):
            tables[alias][name] = {"sum": sum(row["Values"]), "samples": len(row["Values"])}
    functions = {"billing": os.environ["COST_FUNCTION"], **json.loads(os.environ["AGENT_FUNCTIONS"])}
    deployed = {}
    service = client("lambda")
    for alias, name in functions.items():
        config = service.get_function_configuration(FunctionName=name)
        deployed[alias] = {k: config.get(k) for k in ("Runtime", "State", "LastModified", "LastUpdateStatus", "Version")}
    return {"start": start.isoformat(), "end_exclusive": end.isoformat(), "tables": tables, "functions": deployed}


def preview_draft():
    now = int(time.time())
    check_window(now)
    lock = client("dynamodb").get_item(TableName=os.environ["LOCK_TABLE"], Key={"id": {"S": "draft-lock"}},
                                       ConsistentRead=True).get("Item")
    if lock and int(lock["expires"]["N"]) >= now:
        raise Rejected("Draft cooldown in progress.")
    ensure_idle(client("batch"))
    return {"eligible_now": True, "kind": "collect-draft", "next": False, "may_deactivate": True,
            "checked_at": timestamp(now * 1000)}


def cancel_queued_draft(args):
    db = client("dynamodb")
    key = {"id": {"S": "request#" + args["request_id"]}}
    table = os.environ["LOCK_TABLE"]
    prior = db.get_item(TableName=table, Key=key, ConsistentRead=True).get("Item", {})
    job_id = args["job_id"]
    if prior.get("jobId", {}).get("S") != job_id or int(prior["expires"]["N"]) <= int(time.time()):
        raise Rejected("No matching recent manual submission.")
    if "cancelRequested" in prior:
        return {"job_id": job_id, "replayed": True, "check_status": True}
    job = describe(client("batch"), job_id)
    if (kind_of(job) != "collect-draft" or job["jobId"] != job_id
            or job["status"] not in ("SUBMITTED", "PENDING", "RUNNABLE")):
        raise Rejected("Only queued manual draft jobs can be cancelled.")
    try:
        db.update_item(TableName=table, Key=key, UpdateExpression="SET cancelRequested = :now",
                       ConditionExpression="jobId = :j AND attribute_not_exists(cancelRequested) AND #ttl > :now",
                       ExpressionAttributeNames={"#ttl": "expires"},
                       ExpressionAttributeValues={":now": {"N": str(int(time.time()))}, ":j": {"S": job_id}})
    except db.exceptions.ConditionalCheckFailedException as exc:
        raise Rejected("Cancellation already requested or expired. Check get_batch_status.") from exc
    # CancelJob cannot terminate a job that started between our check and this call.
    client("batch", submit=True).cancel_job(jobId=job_id, reason="BCAR operator cancelled queued manual draft")
    return {"job_id": job_id, "replayed": False, "check_status": True}


def run_draft(request_id, failed_id=None):
    # Hold the lock even after an ambiguous SubmitJob timeout. AWS Batch has no client token.
    db = client("dynamodb")
    table = os.environ["LOCK_TABLE"]
    key = {"id": {"S": "request#" + request_id}}
    prior = db.get_item(TableName=table, Key=key, ConsistentRead=True).get("Item")
    if prior:
        if prior.get("retryOf", {}).get("S") != failed_id:
            raise Rejected("Request ID already bound to another operation.")
        if "jobId" not in prior:
            raise Rejected("Submission pending or uncertain. Check get_batch_status.")
        return {"job_id": prior["jobId"]["S"], "replayed": True}
    now = int(time.time())
    check_window(now)
    batch = client("batch")
    if failed_id:
        latest = recent(batch, "collect-draft")
        if latest["jobId"] != failed_id or latest["status"] != "FAILED" or kind_of(latest) != "collect-draft":
            raise Rejected("Only the latest failed draft can be retried.")
    ensure_idle(batch)

    def claim(identifier, seconds):
        return {"Put": {
            "TableName": table, "Item": {**identifier, "expires": {"N": str(now + seconds)}},
            "ConditionExpression": "attribute_not_exists(id) OR #ttl < :now",
            "ExpressionAttributeNames": {"#ttl": "expires"},
            "ExpressionAttributeValues": {":now": {"N": str(now)}},
        }}

    try:
        claims = [claim(key, 86400), claim({"id": {"S": "draft-lock"}}, 900)]
        if failed_id:
            claims[0]["Put"]["Item"]["retryOf"] = {"S": failed_id}
            claims.append(claim({"id": {"S": "retry#" + failed_id}}, 86400))
        db.transact_write_items(TransactItems=claims)
    except db.exceptions.TransactionCanceledException as exc:
        raise Rejected("Duplicate submission or cooldown. Check get_batch_status.") from exc
    job = client("batch", submit=True).submit_job(
        jobName="collect-draft", jobQueue=os.environ["MAIN"], jobDefinition=os.environ["DRAFT_DEFINITION"],
        containerOverrides={"command": ["--job=collect-draft", "--next=false"]},
    )
    db.update_item(TableName=table, Key=key, UpdateExpression="SET jobId = :j",
                   ExpressionAttributeValues={":j": {"S": job["jobId"]}})
    return {"job_id": job["jobId"], "replayed": False}


def call(name, args):
    if name == "get_vehicle_option_trace":
        return option_trace.compare(args["listing_id"], client("dynamodb"), os.environ["CARS_TABLE"])
    if name == "get_cost_summary":
        return cost_summary()
    if name == "get_account_cost_summary":
        return cost_summary(account_view=True)
    if name == "get_resource_status":
        return resource_status()
    if name == "preview_draft":
        return preview_draft()
    if name == "retry_failed_draft":
        return run_draft(args["request_id"], args["job_id"])
    if name == "cancel_queued_draft":
        return cancel_queued_draft(args)
    if name == "run_batch":
        return run_draft(args["request_id"])
    if name == "get_geo_status":
        return geo_status()
    batch = client("batch")
    if name == "get_batch_logs":
        return log_summary(describe(batch, args["job_id"]))
    if name == "get_batch_error_logs":
        return error_logs(describe(batch, args["job_id"]))
    if name == "get_collection_stats":
        draft = recent(batch, "collect-draft", success_only=True)
        result = log_summary(draft)
        if draft.get("createdAt"):
            try:
                result["details"] = health.recent_details(batch, client("logs"), draft, kind_of, log_streams)
            except Exception as exc:
                print("detail summary unavailable", type(exc).__name__)
                result["details"] = {"unavailable": True}
            try:
                result["draft_history"] = health.draft_history(batch, client("logs"), kind_of, log_streams)
            except Exception as exc:
                print("draft history unavailable", type(exc).__name__)
                result["draft_history"] = {"unavailable": True}
        return result
    if name == "get_batch_status":
        if "job_id" in args:
            return summary(describe(batch, args["job_id"]))
        return summary(recent(batch, args.get("kind", "collect-draft")))
    raise Rejected("Unknown tool.")
