"""Allowlisted BCAR operations. No caller-supplied AWS names or log messages."""
import os
import re
import time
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
    "Expected a non-empty vehicle list page": "empty_source_page",
    "Empty draft snapshot": "empty_snapshot",
}
METRICS = re.compile(r"\b(pages|retries|scanned|unique|new|updated|deactivated|conflicts|collected|changed|done|remaining|assigned|released)=(\d{1,9})\b")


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
        connect_timeout=2, read_timeout=4, retries={"total_max_attempts": 1 if submit else 2},
    ))


def describe(batch, job_id):
    jobs = batch.describe_jobs(jobs=[job_id])["jobs"]
    if not jobs:
        raise Rejected("Job outside BCAR scope or not found.")
    kind_of(jobs[0])
    return jobs[0]


def recent(batch, kind, success_only=False):
    queue = os.environ[KINDS[kind][0]]
    pattern = kind + ("-*" if kind in ("collect-detail", "sync-upload") else "")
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


def log_summary(job):
    logs = client("logs")
    containers = [a.get("container", {}) for a in job.get("attempts", [])] + [job["container"]]
    streams = list(dict.fromkeys(c["logStreamName"] for c in containers if c.get("logStreamName")))
    result = []
    for stream in streams[-3:]:
        data = {"source_pages": 0, "errors": {}, "metrics": {}, "truncated": True}
        args = {"logGroupName": os.environ["LOG_GROUP"], "logStreamName": stream, "startFromHead": True}
        for _ in range(4):
            page = logs.get_log_events(**args)
            for event in page["events"]:
                message = event["message"]
                if re.search(r"CollectDraftCarList .*?\b\d+ end\s*$", message):
                    data["source_pages"] += 1
                for marker, label in ERRORS.items():
                    if marker in message:
                        data["errors"][label] = data["errors"].get(label, 0) + 1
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


def run_draft(request_id):
    # Hold the lock even after an ambiguous SubmitJob timeout. AWS Batch has no client token.
    db = client("dynamodb")
    table = os.environ["LOCK_TABLE"]
    key = {"id": {"S": "request#" + request_id}}
    prior = db.get_item(TableName=table, Key=key, ConsistentRead=True).get("Item")
    if prior:
        if "jobId" not in prior:
            raise Rejected("Submission pending or uncertain. Check get_batch_status.")
        return {"job_id": prior["jobId"]["S"], "replayed": True}
    now = int(time.time())
    check_window(now)
    ensure_idle(client("batch"))

    def claim(identifier, seconds):
        return {"Put": {
            "TableName": table, "Item": {**identifier, "expires": {"N": str(now + seconds)}},
            "ConditionExpression": "attribute_not_exists(id) OR expires < :now",
            "ExpressionAttributeValues": {":now": {"N": str(now)}},
        }}

    try:
        db.transact_write_items(TransactItems=[
            claim(key, 86400), claim({"id": {"S": "draft-lock"}}, 900),
        ])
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
    if name == "run_batch":
        return run_draft(args["request_id"])
    if name == "get_geo_status":
        return geo_status()
    batch = client("batch")
    if name == "get_batch_logs":
        return log_summary(describe(batch, args["job_id"]))
    if name == "get_collection_stats":
        return log_summary(recent(batch, "collect-draft", success_only=True))
    if name == "get_batch_status":
        if "job_id" in args:
            return summary(describe(batch, args["job_id"]))
        return summary(recent(batch, args.get("kind", "collect-draft")))
    raise Rejected("Unknown tool.")
