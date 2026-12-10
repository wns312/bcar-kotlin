"""Read remaining active-vehicle backfill work without emitting listing IDs or URLs."""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import re
import subprocess
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urljoin, urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from ops_asset_backfill_rollout import ACCOUNT, COMPANION_NAME, MACHINE, RESUME_ID, RESUME_NAME, TABLE, aws, describe
from ops_asset_throughput_test import log, now_ms


def query_tail(kind):
    options = {
        "TableName": TABLE, "KeyConditionExpression": "listingId = :queue",
        "ExpressionAttributeValues": {":queue": {"S": f"asset-vehicle-queue:{kind}:{RESUME_ID}"}},
        "ProjectionExpression": "referenceId, retryAfter, leaseUntil, sourceListingId", "ConsistentRead": True, "Limit": 50,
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
        stage = "snapshot_" if "snapshot incomplete" in line else ""
        return f"{stage}http_{status[1]}"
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


class NoRedirects(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


opener = build_opener(NoRedirects())


def probe_url(uri, allowed):
    try:
        parts = urlsplit(uri)
        allowed_port = parts.port in (None, 80, 443)
    except ValueError:
        return "invalid_url"
    if parts.scheme not in ("http", "https") or parts.hostname not in allowed or parts.username is not None or not allowed_port:
        return "outside_allowed_origin"
    uri = urlunsplit(("https", parts.hostname, parts.path, parts.query, ""))
    time.sleep(0.5)
    try:
        with opener.open(Request(uri, headers={"Accept": "*/*"}), timeout=12) as response:
            size = response.headers.get("Content-Length", "")
            content_type = response.headers.get_content_type()
            body = response.read(5_120)
    except HTTPError as error:
        return f"http_{error.code}"
    except (URLError, TimeoutError):
        return "transport_error"
    if size.isdigit() and int(size) > 10 * 1024 * 1024:
        return "over_photo_size_limit"
    if not body:
        return "empty_body"
    if body.startswith(b"\xff\xd8\xff"):
        return "jpeg"
    if body.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if body.startswith(b"RIFF") and body[8:12] == b"WEBP":
        return "webp"
    if body.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if body.startswith(b"%PDF"):
        return "pdf"
    if b"<html" in body.lower() or content_type == "text/html":
        if re.search(br"<(?:title|h2)>\s*404\s*-", body, re.I):
            return "html_missing_file"
        if re.search(br"not found|no such key|does not exist|cannot be found|404", body, re.I):
            return "html_missing_marker"
        if re.search(br"access denied|forbidden|blocked|captcha", body, re.I):
            return "html_access_marker"
        return "html_response"
    mime = subprocess.run(["file", "--brief", "--mime-type", "-"], input=body, capture_output=True, check=False).stdout.decode().strip()
    if not re.fullmatch(r"[a-z0-9.+-]+/[a-z0-9.+-]+", mime):
        mime = "unknown"
    return f"body_{mime}"


def existing_references(listing):
    result = aws(
        "dynamodb", "query", TableName=TABLE, KeyConditionExpression="listingId = :id",
        ExpressionAttributeValues={":id": {"S": listing}}, ProjectionExpression="sourceUrl, #type",
        ExpressionAttributeNames={"#type": "type"}, ConsistentRead=True,
    )
    return result["Items"]


def probe_tail(kind):
    response = query_tail(kind)
    if response.get("LastEvaluatedKey") or len(response["Items"]) > 12:
        raise RuntimeError("The live diagnostic is limited to a small exception tail")
    results = Counter()
    for item in response["Items"]:
        if results["http_403"] or results["http_429"]:
            break
        vehicle = aws(
            "dynamodb", "get-item", TableName="bcar-prod-cars", Key={"carNumber": item["referenceId"]},
            ProjectionExpression="isActive, detailPageNum, detail", ConsistentRead=True,
        ).get("Item", {})
        if not vehicle.get("isActive", {}).get("BOOL"):
            results["inactive_or_missing"] += 1
            continue
        listing = item.get("sourceListingId", {}).get("S")
        if listing != f"thebestcar:{vehicle.get('detailPageNum', {}).get('S')}":
            results["superseded_listing"] += 1
            continue
        detail = vehicle.get("detail", {}).get("M", {})
        references = existing_references(listing)
        if kind == "photos":
            existing = {entry["sourceUrl"]["S"] for entry in references if entry.get("type", {}).get("S") == "VEHICLE_IMAGE"}
            urls = [entry["S"] for entry in detail.get("images", {}).get("L", []) if entry.get("S") and entry["S"] not in existing]
            results["already_referenced"] += len(existing)
            for uri in urls[:6]:
                outcome = probe_url(urljoin("https://thebestcar.kr/car/carView.html", uri), {"image.carmodoo.com"})
                results[outcome] += 1
                if outcome in ("http_403", "http_429"):
                    break
        else:
            for entry in references:
                if entry.get("type", {}).get("S") in ("PERFORMANCE_REPORT", "PERFORMANCE_REPORT_SNAPSHOT"):
                    results[f"stored_{entry['type']['S'].lower()}"] += 1
            url = detail.get("carCheckSrc", {}).get("S")
            if url:
                results[probe_url(url, {"ck.carmodoo.com"})] += 1
    return {"kind": kind, "requests": len(response["Items"]), "outcomes": results}


if __name__ == "__main__":
    if aws("sts", "get-caller-identity")["Account"] != ACCOUNT:
        raise RuntimeError("Unexpected AWS account")
    if sys.argv[1:] == ["probe"]:
        with ThreadPoolExecutor(max_workers=2) as pool:
            for result in pool.map(probe_tail, ("photos", "inspection_report")):
                log("BACKFILL_SOURCE_PROBE", result)
        sys.exit(0)
    with ThreadPoolExecutor(max_workers=4) as pool:
        photos = pool.submit(inspect_tail, "photos", "photos")
        records = pool.submit(inspect_tail, "inspection_report", "inspection-report")
        runs = list(pool.map(describe, (RESUME_NAME, COMPANION_NAME)))
        log("BACKFILL_TAIL", {"check_ms": now_ms(), "executions": [run["status"] if run else None for run in runs],
                              "assets": [photos.result(), records.result()]})
