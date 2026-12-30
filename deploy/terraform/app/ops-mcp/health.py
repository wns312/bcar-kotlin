"""Aggregate fixed operational signals. Never return raw lines, stream names, job arguments or vehicle IDs."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import os
import re
import time

KST = timezone(timedelta(hours=9))
COMPLETION = re.compile(
    r"Job 'collect-detail' completed:.*?shard=(\d{1,3})/(\d{1,3}) hop=(\d{1,4}) done=(\d{1,7}) "
    r"remaining=(\d{1,7}) blocked=(true|false) refreshed=(\d{1,7})\b"
)
SIGNALS = {
    "AssetSourceHttpException": "source_http_exception",
    "SocketTimeoutException": "timeout", "timed out": "timeout",
    "UnknownHostException": "dns_failure", "ConnectException": "connect_failure",
    "SSLHandshakeException": "tls_failure", "response was empty": "empty_response",
}
# The filter and projection each use a closed set of publisher messages.
GEO_METRICS = [
    ("GEO source gate", r"GEO source gate: thebestcar pause status (0|[45]\d\d)\b", ("thebestcar_pause_status",)),
    ("GEO active keys", r"GEO active keys: (\d+) active, (\d+) with replacement characters, (\d+) missing details",
     ("active_vehicles", "damaged_vehicle_numbers", "missing_details")),
    ("GEO inventory counts", r"GEO inventory counts: (\d+) active details, (\d+) with photo references, (\d+) matched, (\d+) valid",
     ("active_details", "photo_references", "matched_photos", "valid_listings")),
    ("GEO ZIP views", r"GEO ZIP views: (\d+) verified, including (\d+) reused, (\d+) archive errors",
     ("verified_reports", "reused_reports", "archive_errors")),
    ("Public approval review has", r"Public approval review has (\d+) candidates", ("candidates",)),
    ("Private GEO is current at", r"Private GEO is current at (\d+) listings and (\d+) ZIP views", ("preview", "reports")),
    ("active listings with archived photos", r"Prepared (\d+) active listings with archived photos and (\d+) inspection reports",
     ("preview", "reports")),
    ("BCAR Motors release has", r"BCAR Motors release has (\d+) approved listings", ("published",)),
    ("BCAR Motors release is current at", r"BCAR Motors release is current at (\d+) approved listings", ("published",)),
    ("Excluded for missing or conflicting trade", r"trade information: (\d+)", ("excluded_trade",)),
    ("Additional exclusions", r"Additional exclusions: presentation=(\d+), options=(\d+), liens=(\d+), report year=(\d+)",
     ("excluded_presentation", "excluded_options", "excluded_liens", "excluded_report_year")),
]


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, KST).isoformat(timespec="seconds")


def detail_signals(message):
    result = {}
    if "Blocked after " in message:
        status = re.search(r"\bHTTP ([45]\d\d)\b", message)
        result["reason"] = ("http_" + status[1]) if status else next(
            (value for marker, value in SIGNALS.items() if marker in message), "source_unavailable")
        failure = re.search(r"\borigin=(HTTP|GATE) status=([45]\d\d) retryAfterPresent=(true|false)\b", message)
        if failure:
            origin, code, retry_after = failure.groups()
            result.update(reason=origin.lower() + "_" + code, retry_after_present=retry_after == "true")
        phase = re.search(r"\bphase=(NEW|REFRESH)\b", message)
        if phase:
            result["blocked_phase"] = phase[1].lower()
        if "thebestcar detail" in message:
            result["source"] = "thebestcar"
        elif "carmodoo:" in message:
            result["source"] = "carmodoo"
    fallback = re.search(r"thebestcar fallback paused origin=(HTTP|GATE) status=(403|429)\b", message)
    if fallback:
        result["fallback_reason"] = fallback[1].lower() + "_" + fallback[2]
    if "Job 'collect-detail' completed:" in message:
        outcome = re.search(r"\boutcome=(COMPLETE|DEFERRED|PAUSED|UNAVAILABLE|STOPPED)\b", message)
        if outcome:
            result["outcome"] = outcome[1].lower()
        for key, value in re.findall(r"\b(deferred|postponed|refreshAttempted|refreshDeferred)=(\d{1,7})\b", message):
            result[key] = int(value)
        for key, value in re.findall(r"\b(newBlocked|refreshBlocked)=(true|false)\b", message):
            result[key] = value == "true"
    match = COMPLETION.search(message)
    if match:
        fields = ("shard", "shards", "hop", "done", "remaining", "blocked", "refreshed")
        result.update({k: v == "true" if k == "blocked" else int(v) for k, v in zip(fields, match.groups())})
    return result


def recent_details(batch, logs, draft, kind_of, streams):
    # Only terminal summaries for the current window. Never sum 'remaining' across retries.
    start = draft["createdAt"]
    # A JOB_NAME wildcard groups results by name. An old job for one shard
    # does not imply that the other shards have no newer jobs.
    args = dict(jobQueue=os.environ["DETAIL"], maxResults=100,
                filters=[{"name": "AFTER_CREATED_AT", "values": [str(start - 1)]}])
    found = {}
    partial = True
    for _ in range(8):
        page = batch.list_jobs(**args)
        rows = page["jobSummaryList"]
        found.update({j["jobId"]: j for j in rows if j["createdAt"] >= start
                      and (j["jobName"] == "collect-detail" or j["jobName"].startswith("collect-detail-"))})
        if not page.get("nextToken"):
            partial = False
            break
        args["nextToken"] = page["nextToken"]
    jobs = sorted(found.values(), key=lambda j: j["createdAt"], reverse=True)
    finished = [j for j in jobs if j["status"] == "SUCCEEDED"]
    ids = [j["jobId"] for j in finished[:35]]
    described = batch.describe_jobs(jobs=ids)["jobs"] if ids else []
    partial |= len(described) != len(finished)
    scoped = [j for j in described if j["jobId"] in ids and kind_of(j) == "collect-detail" and j["status"] == "SUCCEEDED"]
    partial |= len(scoped) != len(described)

    first = time.monotonic()

    def one(item):
        index, job = item
        names = streams(job)
        if not names:
            return {}
        # Pace GetLogEvents across shards, leaving room for the draft log.
        time.sleep(max(0, first + index * 0.125 - time.monotonic()))
        events = logs.get_log_events(logGroupName=os.environ["LOG_GROUP"], logStreamName=names[-1],
                                     startFromHead=False, limit=60)["events"]
        data = {}
        for event in events:
            data.update(detail_signals(event["message"]))
        return data

    latest = {}
    blocked = empty = 0
    with ThreadPoolExecutor(max_workers=4) as pool:
        ordered = sorted(scoped, key=lambda j: j["createdAt"])
        for job, value in zip(ordered, pool.map(one, enumerate(ordered))):
            if "shard" not in value:
                partial = True
                continue
            blocked += value["blocked"]
            empty += value["done"] == 0
            latest[value["shard"]] = {**value, "created": iso(job["createdAt"])}
    widths = {v["shards"] for v in latest.values()}
    coverage = len(widths) == 1 and set(latest) == set(range(next(iter(widths))))
    counts = {state: sum(j["status"] == state for j in jobs) for state in ("SUCCEEDED", "FAILED")}
    return {"since": iso(start), "jobs": len(jobs), "succeeded": counts["SUCCEEDED"], "failed": counts["FAILED"],
            "partial": partial or not coverage or len(finished) != len(jobs),
            "blocked_jobs": blocked, "zero_processed_jobs": empty,
            "blocked_shards": sum(v["blocked"] for v in latest.values()),
            "remaining_in_observed_shards": sum(v["remaining"] for v in latest.values()),
            "latest_per_shard": [latest[k] for k in sorted(latest)]}


def draft_history(batch, logs, kind_of, streams):
    page = batch.list_jobs(jobQueue=os.environ["MAIN"], maxResults=100,
                           filters=[{"name": "JOB_NAME", "values": ["collect-draft"]}])
    ids = [job["jobId"] for job in page["jobSummaryList"] if job["status"] == "SUCCEEDED"][:8]
    if not ids:
        return []
    jobs = batch.describe_jobs(jobs=ids)["jobs"]
    result = []
    for job in sorted(jobs, key=lambda j: j["createdAt"], reverse=True):
        if job["jobId"] not in ids or kind_of(job) != "collect-draft" or job["status"] != "SUCCEEDED":
            continue
        data = {"created": iso(job["createdAt"]), "job_id": job["jobId"]}
        names = streams(job)
        if names:
            time.sleep(0.125)
            events = logs.get_log_events(logGroupName=os.environ["LOG_GROUP"], logStreamName=names[-1],
                                         startFromHead=False, limit=100)["events"]
            for event in events:
                line = event["message"]
                if "Draft scan completed:" in line:
                    data.update({k: int(v) for k, v in re.findall(r"\b(unique|new|updated|deactivated)=(\d{1,9})\b", line)})
        data["complete"] = all(k in data for k in ("unique", "new", "deactivated", "updated"))
        if data["complete"]:
            data["all_new"] = data["unique"] > 0 and data["unique"] == data["new"]
        result.append(data)
    return result


def geo_counts(logs):
    end = int(time.time() * 1000)
    start = end - 86400000
    # FilterLogEvents scans oldest first. Read the newest hour first even if
    # the historical scan runs out of budget in the 25-second Lambda.
    split = end - 3600000
    args = dict(logGroupName=os.environ["GEO_LOG_GROUP"], startTime=split, endTime=end,
                filterPattern=" ".join('?"' + marker + '"' for marker, _, _ in GEO_METRICS))
    metrics = {}
    deadline = time.monotonic() + 15
    truncated = True
    for _ in range(80):
        if time.monotonic() >= deadline:
            break
        page = logs.filter_log_events(**args)
        for event in page["events"]:
            for marker, pattern, fields in GEO_METRICS:
                if marker not in event["message"]:
                    continue
                match = re.search(pattern, event["message"])
                if match and all(len(n) <= 9 for n in match.groups()):
                    for key, n in zip(fields, match.groups()):
                        metrics.setdefault(key, []).append((event["timestamp"], int(n)))
        if page.get("nextToken"):
            if page["nextToken"] == args.get("nextToken"):
                break
            args["nextToken"] = page["nextToken"]
        elif args["startTime"] == split:
            args.pop("nextToken", None)
            args.update(startTime=start, endTime=split)
        else:
            truncated = False
            break
    result = {"since": iso(start), "until": iso(end), "truncated": truncated, "latest": {}}
    for key, values in metrics.items():
        values.sort()
        ts, count = values[-1]
        result["latest"][key] = {"at": iso(ts), "count": count}
        if key in ("candidates", "preview", "published") and count == 0:
            last = next((i for i in reversed(range(len(values))) if values[i][1] > 0), -1)
            info = {"first_zero_in_window": iso(values[last + 1][0])}
            if last >= 0:
                info.update(prior_at=iso(values[last][0]), prior_count=values[last][1])
            result[key + "_zero"] = info
    return result
