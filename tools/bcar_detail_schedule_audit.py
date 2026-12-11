# /// script
# requires-python = ">=3.11"
# dependencies = ["boto3"]
# ///
"""Read exact production Batch descendants and emit aggregate detail collection results."""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
import os
import re

import boto3
from botocore.config import Config

KST = timezone(timedelta(hours=9))
DETAIL = re.compile(r"collect-detail-shards(\d+)-shard(\d+)-hop(\d+)-idle\d+")
SUBMITTED = re.compile(r"Submitted job '(collect-detail-shards\d+-shard\d+-hop\d+-idle\d+)' id=([a-f0-9-]+)")
ASSIGNMENT = re.compile(r"Detail shard (\d+)/(\d+) assigned source (carmodoo:[a-z0-9-]+)")
RESULT = re.compile(r"Job 'collect-detail' completed: .*?\bdone=(\d+) remaining=(\d+) blocked=(true|false) .*?chainEnded=(true|false)")
QUEUED = re.compile(r"ASSET_COLLECTION source=([a-z0-9:-]+) kind=(photos|inspection_report) stage=detail outcome=queued\b")
BLOCKED_HTTP = re.compile(r"detail response HTTP (403|429)")
FETCH_FAILURE = re.compile(r"Blocked after \d+ cars: .*?(timed out|was empty|HTTP \d{3}|failed \([A-Za-z0-9_]+\))")
GROUP = "/aws/batch/bcar-prod"


def kst(value):
    return datetime.fromtimestamp(value / 1000, tz=KST).isoformat(timespec="seconds") if value else None


def read_lines(logs, job):
    stream = job.get("container", {}).get("logStreamName")
    if not stream:
        return []
    args = {"logGroupName": GROUP, "logStreamName": stream, "startFromHead": True}
    if job.get("stoppedAt"):
        args["endTime"] = job["stoppedAt"] + 60_000
    lines = []
    try:
        for _ in range(80):
            page = logs.get_log_events(**args)
            lines.extend((event["timestamp"], event["message"]) for event in page["events"])
            token = page["nextForwardToken"]
            if token == args.get("nextToken"):
                return lines
            args["nextToken"] = token
    except logs.exceptions.ResourceNotFoundException:
        return []
    raise RuntimeError("Log page limit reached while checking a Batch job")


def detail_observation(logs, job):
    count, shard, hop = map(int, DETAIL.fullmatch(job["jobName"]).groups())
    events = read_lines(logs, job)
    site = None
    assigned_at = None
    result = None
    queued = Counter()
    codes = Counter()
    outcomes = Counter()
    next_jobs = []
    for timestamp, message in events:
        for match in SUBMITTED.finditer(message):
            next_jobs.append(match[2])
        if match := ASSIGNMENT.search(message):
            if tuple(map(int, match.groups()[:2])) == (shard, count):
                site, assigned_at = match[3], timestamp
        if match := RESULT.search(message):
            result = {
                "processed": int(match[1]), "remaining": int(match[2]),
                "blocked": match[3] == "true", "chain_ended": match[4] == "true",
            }
        if match := QUEUED.search(message):
            queued[(match[1], match[2])] += 1
        if match := BLOCKED_HTTP.search(message):
            codes[match[1]] += 1
        if match := FETCH_FAILURE.search(message):
            outcomes[match[1]] += 1
        elif "승계 매물 제외:" in message:
            outcomes["takeover_excluded"] += 1
        elif "월납입금 가격 제외:" in message:
            outcomes["lease_price_excluded"] += 1
        elif "Unparseable detail for" in message:
            outcomes["unparseable"] += 1
        elif "changed while collecting details" in message:
            outcomes["changed_before_save"] += 1
    observation = {
        "shard_count": count, "shard": shard, "hop": hop, "site": site, "status": job["status"],
        "started": kst(job.get("startedAt")), "stopped": kst(job.get("stoppedAt")),
        "assigned": kst(assigned_at), "result": result,
        "queued": [[s, kind, total] for (s, kind), total in sorted(queued.items())], "blocked_http": dict(codes),
        "outcomes": dict(outcomes),
    }
    return observation, next_jobs, job.get("startedAt"), job.get("stoppedAt")


def overlap(intervals):
    points = sorted((ts, delta) for start, stop in intervals if start and stop and start < stop
                    for ts, delta in ((start, 1), (stop, -1)))
    active = peak = 0
    for _, delta in points:
        active += delta
        peak = max(peak, active)
    return peak


def main():
    start = datetime.fromisoformat(os.environ["BCAR_R2_AUDIT_SINCE"])
    assert start.tzinfo is not None
    since, end = (int(t.timestamp() * 1000) for t in (start, start + timedelta(minutes=30)))
    session = boto3.Session(region_name="ap-northeast-2")
    assert session.client("sts").get_caller_identity()["Account"] == "313736530215"
    batch = session.client("batch")
    logs = session.client("logs", config=Config(retries={"mode": "standard", "max_attempts": 6}))
    parents = [item for page in batch.get_paginator("list_jobs").paginate(
        jobQueue="bcar-prod-queue", filters=[{"name": "JOB_NAME", "values": ["collect-draft"]}],
    ) for item in page["jobSummaryList"] if since <= item["createdAt"] < end]
    for parent in sorted(parents, key=lambda job: job["createdAt"]):
        job = batch.describe_jobs(jobs=[parent["jobId"]])["jobs"][0]
        root_ids = list(dict.fromkeys(match[2] for _, line in read_lines(logs, job) for match in SUBMITTED.finditer(line)))
        checked = set()
        pending = root_ids
        observations = []
        intervals = []
        with ThreadPoolExecutor(max_workers=8) as pool:
            while pending and len(checked) < 300:
                group, pending = pending[:100], pending[100:]
                group = [item for item in dict.fromkeys(group) if item not in checked]
                if not group:
                    continue
                checked.update(group)
                details = batch.describe_jobs(jobs=group)["jobs"]
                for row, children, started, stopped in pool.map(lambda item: detail_observation(logs, item), details):
                    observations.append(row)
                    pending.extend(children)
                    if row["hop"] == 0:
                        intervals.append((started, stopped))
        print("BCAR_DETAIL_AUDIT " + json.dumps({
            "parent_created": kst(job["createdAt"]), "parent_started": kst(job.get("startedAt")),
            "parent_stopped": kst(job.get("stoppedAt")), "parent_status": job["status"],
            "initial_jobs_submitted": len(root_ids), "initial_peak_running": overlap(intervals),
            "all_initial_running_at": kst(max(left for left, _ in intervals)) if len(intervals) == 8 and overlap(intervals) == 8 else None,
            "additional_jobs_unchecked": len(pending), "details": sorted(observations, key=lambda row: (row["shard"], row["hop"])),
        }, ensure_ascii=False))
    if not parents:
        print("BCAR_DETAIL_AUDIT " + json.dumps({"parent_jobs_found": 0, "window_start": kst(since), "window_end": kst(end)}))


if __name__ == "__main__":
    main()
