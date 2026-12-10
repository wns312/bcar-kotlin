"""Read remaining active-vehicle backfill work without emitting listing IDs or URLs."""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import re

from ops_asset_backfill_rollout import ACCOUNT, COMPANION_NAME, MACHINE, RESUME_ID, RESUME_NAME, TABLE, aws, describe
from ops_asset_throughput_test import log, now_ms


def query_tail(kind):
    options = {
        "TableName": TABLE, "KeyConditionExpression": "listingId = :queue",
        "ExpressionAttributeValues": {":queue": {"S": f"asset-vehicle-queue:{kind}:{RESUME_ID}"}},
        "ProjectionExpression": "referenceId, retryAfter, leaseUntil", "ConsistentRead": True, "Limit": 50,
    }
    return aws("dynamodb", "query", **options)


def recent_worker_streams(kind, cutoff):
    options = {
        "jobQueue": "bcar-prod-queue", "filters": [{"name": "JOB_NAME", "values": [f"{MACHINE}-{RESUME_ID}-{kind}-*"]}],
        "maxResults": 100,
    }
    ids = set()
    while True:
        listing = aws("batch", "list-jobs", **options)
        for job in listing["jobSummaryList"]:
            if job.get("startedAt") and (not job.get("stoppedAt") or job["stoppedAt"] >= cutoff):
                ids.add(job["jobId"])
        if not listing.get("nextToken"):
            break
        options["nextToken"] = listing["nextToken"]
    if not ids:
        return []
    jobs = aws("batch", "describe-jobs", jobs=sorted(ids))["jobs"]
    return [job["container"]["logStreamName"] for job in jobs if job.get("container", {}).get("logStreamName")]


def classify(line):
    status = re.search(r"source HTTP (\d{3})", line)
    error = re.search(r"\b([A-Za-z]+(?:Exception|Error))\b", line)
    if status:
        return f"http_{status[1]}"
    if error:
        return error[1]
    if "timed out" in line:
        return "timeout"
    if "scan complete" in line or "archived inspection report" in line or "reused inspection report" in line:
        return "processed"
    if "failed source validation" in line:
        return "source_validation"
    return "other"


def latest_outcomes(vehicles, streams, cutoff):
    latest = {}
    if not streams:
        return latest
    options = {
        "logGroupName": "/aws/batch/bcar-prod", "logStreamNames": streams, "startTime": cutoff,
        "filterPattern": '"Vehicle" "collection"', "limit": 1000,
    }
    while True:
        response = aws("logs", "filter-log-events", **options)
        for event in response["events"]:
            match = re.search(r"Vehicle (\S+) (?:photo|inspection report) collection\. (.*)", event["message"])
            if match and match[1] in vehicles and event["timestamp"] >= latest.get(match[1], (0, None))[0]:
                latest[match[1]] = (event["timestamp"], classify(match[2]))
        token = response.get("nextToken")
        if not token or token == options.get("nextToken"):
            return latest
        options["nextToken"] = token


def inspect_tail(kind, job_kind):
    response = query_tail(kind)
    cutoff = now_ms() - 150 * 60_000
    items = response["Items"]
    vehicles = {item["referenceId"]["S"] for item in items}
    outcomes = latest_outcomes(vehicles, recent_worker_streams(job_kind, cutoff), cutoff) if items and not response.get("LastEvaluatedKey") else {}
    retry = [int(item["retryAfter"]["N"]) for item in items if "retryAfter" in item]
    lease = [int(item["leaseUntil"]["N"]) for item in items if "leaseUntil" in item]
    current = now_ms()
    return {
        "kind": kind, "pending_sample": len(items), "has_more": bool(response.get("LastEvaluatedKey")),
        "retry_wait": sum(value > current for value in retry), "in_flight": sum(value > current for value in lease),
        "next_retry_ms": min((value for value in retry if value > current), default=None),
        "outcomes": Counter(outcomes.get(vehicle, (0, "unobserved"))[1] for vehicle in vehicles),
    }


if __name__ == "__main__":
    if aws("sts", "get-caller-identity")["Account"] != ACCOUNT:
        raise RuntimeError("Unexpected AWS account")
    with ThreadPoolExecutor(max_workers=4) as pool:
        photos = pool.submit(inspect_tail, "photos", "photos")
        records = pool.submit(inspect_tail, "inspection_report", "inspection-report")
        runs = list(pool.map(describe, (RESUME_NAME, COMPANION_NAME)))
        log("BACKFILL_TAIL", {"check_ms": now_ms(), "executions": [run["status"] if run else None for run in runs],
                              "assets": [photos.result(), records.result()]})
