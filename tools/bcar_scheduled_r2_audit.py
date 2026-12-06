# /// script
# requires-python = ">=3.11"
# dependencies = ["boto3"]
# ///
"""Read production jobs and current photo references from approved Actions credentials."""

import hashlib
import json
import os
import re
from datetime import datetime

import boto3
from botocore.config import Config

REFERENCE_TABLE = "bcar-prod-asset-references"
REGION = "ap-northeast-2"
QUEUE_PARTITION = "asset-photo-queue:thebestcar"
LOG_GROUP = "/aws/batch/bcar-prod"
VEHICLE_COLLECTION = re.compile(r"Vehicle ([0-9]{2,3}[가-힣][0-9]{4}) photo collection.*?archived (\d+) images")


def summaries(batch, queue, since, matches):
    pages = batch.get_paginator("list_jobs").paginate(
        jobQueue=queue,
        filters=[{"name": "AFTER_CREATED_AT", "values": [str(since)]}],
    )
    return [job for page in pages for job in page["jobSummaryList"] if matches(job["jobName"])]


def job_logs(batch, logs, summaries_to_read):
    for offset in range(0, len(summaries_to_read), 100):
        ids = [job["jobId"] for job in summaries_to_read[offset:offset + 100]]
        for job in batch.describe_jobs(jobs=ids)["jobs"]:
            stream = job.get("container", {}).get("logStreamName")
            if not stream:
                continue
            try:
                token = None
                lines = []
                while True:
                    request = {"logGroupName": LOG_GROUP, "logStreamName": stream, "startFromHead": True}
                    if token:
                        request["nextToken"] = token
                    reply = logs.get_log_events(**request)
                    lines.extend(event["message"] for event in reply["events"])
                    if reply["nextForwardToken"] == token:
                        break
                    token = reply["nextForwardToken"]
            except logs.exceptions.ResourceNotFoundException:
                continue
            yield job, lines


def normal_registration(batch, logs, since):
    definitions = batch.describe_job_definitions(jobDefinitionName="bcar-prod-sync-upload-job", status="ACTIVE")["jobDefinitions"]
    definition = max(definitions, key=lambda item: item["revision"])
    properties = definition["containerProperties"]
    jobs = summaries(batch, "bcar-prod-sync-and-upload-queue", since, lambda name: name.startswith("sync-upload-"))
    observations = []
    for job, lines in job_logs(batch, logs, jobs):
        args = job.get("container", {}).get("command", [])
        if "--submit=false" in args or not job.get("jobDefinition", "").split("/")[-1].startswith("bcar-prod-sync-upload-job:"):
            continue
        archived = sum("Loaded archived upload photos" in line for line in lines)
        origin = sum("Using source upload photos" in line for line in lines)
        uploaded = sum(re.search(r"\s올림 \d+/\d+:", line) is not None for line in lines)
        failures = sum("업로드 실패:" in line for line in lines)
        observations.append({"job": job["jobId"], "name": job["jobName"], "status": job["status"],
                             "selected_r2": archived, "selected_origin": origin, "uploaded": uploaded, "upload_failures": failures})
    return {"active_definition": definition["jobDefinitionArn"],
            "profiles": [entry["value"] for entry in properties.get("environment", []) if entry["name"] == "SPRING_PROFILES_ACTIVE"],
            "role": properties["jobRoleArn"].split("/")[-1], "jobs": observations}


def verify_snapshot(database, plate, start):
    car = database.get_item(TableName="bcar-prod-cars", Key={"carNumber": {"S": plate}}, ConsistentRead=True,
                            ProjectionExpression="detailPageNum,isActive,detail.images").get("Item", {})
    if not car.get("isActive", {}).get("BOOL") or "detailPageNum" not in car:
        return None
    listing = car["detailPageNum"]["S"]
    snapshot = database.get_item(
        TableName=REFERENCE_TABLE, ConsistentRead=True,
        Key={"listingId": {"S": f"asset-current:thebestcar:{listing}"},
             "referenceId": {"S": hashlib.sha256(plate.encode()).hexdigest()}},
    ).get("Item", {})
    detail = car.get("detail", {}).get("M", {})
    urls = [item["S"] for item in detail.get("images", {}).get("L", [])]
    fingerprint = hashlib.sha256("".join(f"{len(url)}:{url}" for url in urls).encode()).hexdigest()
    observed = int(snapshot.get("observedAtMs", {}).get("N", 0))
    if observed < start or snapshot.get("photoListHash", {}).get("S") != fingerprint:
        return None
    versions = snapshot.get("versionsByOrder", {}).get("M", {})
    if not versions:
        return None
    first = min(versions, key=int)
    return {"vehicle": plate, "source_listing": listing, "observed_at_ms": observed, "source_photo_count": len(urls),
            "archived_photo_count": len(versions), "required_orders_present": all(str(i) in versions for i in range(min(16, len(urls)))),
            "sample_sha": versions[first]["S"]}


def verify_r2_sample(session, expected_sha):
    secret = session.client("secretsmanager").get_secret_value(SecretId="bcar-prod-upload-r2")
    settings = json.loads(secret["SecretString"])
    prefix = "upload.image-shadow.r2."
    client = session.client("s3", region_name="auto", endpoint_url=settings[prefix + "endpoint"],
                            aws_access_key_id=settings[prefix + "access-key-id"],
                            aws_secret_access_key=settings[prefix + "secret-access-key"],
                            config=Config(s3={"addressing_style": "path"}, connect_timeout=4, read_timeout=8))
    with client.get_object(Bucket=settings[prefix + "bucket"], Key=f"assets/sha256/{expected_sha[:2]}/{expected_sha}")["Body"] as body:
        return hashlib.sha256(body.read()).hexdigest() == expected_sha


def main():
    timestamp = datetime.fromisoformat(os.environ["BCAR_R2_AUDIT_SINCE"])
    if timestamp.tzinfo is None:
        raise ValueError("The audit start requires an explicit timezone")
    since = int(timestamp.timestamp() * 1000)
    session = boto3.Session(region_name=REGION)
    assert session.client("sts").get_caller_identity()["Account"] == "313736530215"
    scheduler = session.client("scheduler")
    schedules = {name: scheduler.get_schedule(Name=name) for name in ("bcar-prod-pipeline", "bcar-prod-asset-incremental")}
    database = session.client("dynamodb")
    pages = database.get_paginator("query").paginate(
        TableName=REFERENCE_TABLE, ConsistentRead=True, Select="COUNT",
        KeyConditionExpression="listingId = :queue", ExpressionAttributeValues={":queue": {"S": QUEUE_PARTITION}},
    )
    queue_depth = sum(page["Count"] for page in pages)
    batch = session.client("batch")
    details = summaries(batch, "bcar-prod-detail-queue", since, lambda name: name.startswith("collect-detail") and "admin" not in name)
    photo_jobs = summaries(batch, "bcar-prod-queue", since, lambda name: name == "asset-incremental")
    logs = session.client("logs")
    detail_results = [{"job": job["jobId"], "finished_at_ms": job.get("stoppedAt"),
                       "summary": [line.split("completed:", 1)[1].strip() for line in lines
                                   if "Job 'collect-detail' completed:" in line]}
                      for job, lines in job_logs(batch, logs, details)]
    photos = []
    for job, lines in job_logs(batch, logs, photo_jobs):
        for line in lines:
            match = VEHICLE_COLLECTION.search(line)
            if not match or int(match[2]) == 0 or "paused" in line:
                continue
            snapshot = verify_snapshot(database, match[1], max(since, job.get("startedAt", since)))
            if snapshot:
                sha = snapshot.pop("sample_sha")
                snapshot["r2_sample_matches_sha256"] = verify_r2_sample(session, sha) if not photos else None
                photos.append(snapshot | {"job": job["jobId"], "status": job["status"]})
    print("BCAR_R2_AUDIT " + json.dumps({"since": timestamp.isoformat(),
          "schedules": {name: {key: val[key] for key in ("State", "ScheduleExpression", "ScheduleExpressionTimezone")}
                        for name, val in schedules.items()}, "queue_depth": queue_depth,
          "detail_jobs": {job["jobId"]: job["status"] for job in details}, "detail_results": detail_results,
          "scheduled_photo_jobs": {job["jobId"]: job["status"] for job in photo_jobs}, "photos": photos,
          "registration": normal_registration(batch, logs, since)}, ensure_ascii=False))


# Bounded event-level check of the same completed production cycle.
from collections import Counter, defaultdict

TERMINAL_OK = re.compile(r"\s올림 \d+/\d+:\s+([0-9]{2,3}[가-힣][0-9]{4})")
TERMINAL_FAIL = re.compile(r"업로드 실패:\s+([0-9]{2,3}[가-힣][0-9]{4})")
LIMIT = int(datetime.fromisoformat("2026-12-07T04:40:41+09:00").timestamp() * 1000)


def events_by_job(batch, logs, jobs, since):
    ids = [job["jobId"] for job in jobs if job["createdAt"] < LIMIT]
    for offset in range(0, len(ids), 100):
        for job in batch.describe_jobs(jobs=ids[offset:offset + 100])["jobs"]:
            stream = job.get("container", {}).get("logStreamName")
            lines = []
            if stream:
                opts = {"logGroupName": LOG_GROUP, "logStreamName": stream, "startTime": since,
                        "endTime": LIMIT, "startFromHead": True}
                try:
                    for _ in range(150):
                        result = logs.get_log_events(**opts)
                        lines.extend((event["timestamp"], event["message"]) for event in result["events"])
                        token = result["nextForwardToken"]
                        if token == opts.get("nextToken"):
                            break
                        opts["nextToken"] = token
                    else:
                        raise RuntimeError("Log pagination limit exceeded")
                except logs.exceptions.ResourceNotFoundException:
                    pass
            yield job, lines


def diagnostics(job, events):
    content = "\n".join(line for _, line in events)
    sigs = []
    for label, pattern in (
        ("maintenance_notice", r"(?i)maintenance|점검\s*(안내|중|페이지)|서비스 점검"),
        ("login_failure", r"(?i)login[^\n]{0,65}(fail|timeout|required|redirect|reject)|로그인[^\n]{0,50}(실패|시간|불가|안내)"),
        ("playwright_timeout", r"(?i)Playwright.{0,40}Timeout|TimeoutError|Timeout \d+ms exceeded"),
        ("no_browser_context", r"(?i)TargetClosedError|page or context .*closed"),
        ("quota", r"(무료 등록 한도|잔여 한도|무료 등록 건수)"),
        ("category_missing", r"(?i)no category tree|분류 불가"),
        ("navigation_error", r"(?i)net::ERR_[A-Z_]+"),
    ):
        if re.search(pattern, content):
            sigs.append(label)
    kinds = sorted(set(re.findall(r"\b([A-Za-z][A-Za-z0-9]*(?:Exception|Error))(?=[:\n])", content)))[:8]
    operations = sorted(set(re.findall(r"(?i)\b(?:Page|Locator|Browser)\.(?:waitForURL|waitForSelector|navigate|click|fill|waitForLoadState)\b", content)))[:6]
    start_markers = {"entered_login": bool(re.search(r"(?i)TargetAdminLogin|login|로그인",content)),
                     "entered_upload": bool(re.search(r"Loaded archived upload photos|Using source upload photos|업로드 실패:",content))}
    return {
        "account": job["jobName"].removeprefix("sync-upload-user"),
        "status_reason": job.get("statusReason", ""),
        "exit_code": job.get("container", {}).get("exitCode"),
        "signatures": sigs, "exception_types": kinds, "operations": operations, **start_markers,
    }


def correlate():
    timestamp = datetime.fromisoformat(os.environ["BCAR_R2_AUDIT_SINCE"])
    since = int(timestamp.timestamp() * 1000)
    session = boto3.Session(region_name=REGION)
    assert session.client("sts").get_caller_identity()["Account"] == "313736530215"
    logs, batch, db = session.client("logs"), session.client("batch"), session.client("dynamodb")
    photo_jobs = summaries(batch,"bcar-prod-queue",since,lambda name: name == "asset-incremental")
    archive_by_plate = defaultdict(list)
    archive_status = Counter()
    for job, lines in events_by_job(batch, logs, photo_jobs, since):
        for occurred, line in lines:
            match = VEHICLE_COLLECTION.search(line)
            if not match:
                continue
            archive_status["photo_vehicle_lines"] += 1
            if int(match[2]) == 0 or re.search(r"paused|failed", line, re.I):
                archive_status["zero_or_warning_lines"] += 1
                continue
            current = verify_snapshot(db, match[1], max(since, job.get("startedAt", since)))
            if current and current["observed_at_ms"] <= occurred:
                archive_by_plate[match[1]].append((occurred,current))
    jobs = summaries(batch,"bcar-prod-sync-and-upload-queue",since,lambda name:name.startswith("sync-upload-"))
    counts = Counter()
    definitions = Counter()
    profiles = Counter()
    failure_notes = []
    eligible_matches = []
    for job, lines in events_by_job(batch, logs, jobs, since):
        container = job.get("container", {})
        args = container.get("command", [])
        definition = job.get("jobDefinition", "").split("/")[-1]
        if (not definition.startswith("bcar-prod-sync-upload-job:") or
                any(arg in args for arg in ("--submit=false", "--archive-pilot=true"))):
            continue
        counts[f"jobs_{job['status']}"] += 1
        definitions[definition] += 1
        values={e["name"]:e["value"] for e in container.get("environment",[])}
        profiles[values.get("SPRING_PROFILES_ACTIVE","(not resolved in container)")]+=1
        if job["status"]=="FAILED":
            failure_notes.append(diagnostics(job,lines))
        pending = None
        for occurred, line in lines:
            if "Loaded archived upload photos" in line or "Using source upload photos" in line:
                if pending is not None:
                    counts[f"{pending[0]}_without_outcome"] += 1
                mode = "r2" if "Loaded archived upload photos" in line else "source"
                pending = (mode, occurred)
                counts[f"{mode}_selected"] += 1
                continue
            ok = TERMINAL_OK.search(line)
            failed = TERMINAL_FAIL.search(line)
            if not ok and not failed:
                continue
            if pending is None:
                counts["outcomes_without_photo_selection"] += 1
                continue
            mode, selected_at = pending
            pending = None
            counts[f"{mode}_{'posted' if ok else 'failed'}"] += 1
            if not ok:
                continue
            plate = ok[1]
            snapshots = archive_by_plate.get(plate, [])
            before = [entry for entry in snapshots if entry[0] <= selected_at]
            if before:
                counts[f"{mode}_posted_after_same_cycle_archive"] += 1
                if mode == "r2":
                    at, snapshot = max(before, key=lambda item:item[0])
                    eligible_matches.append({"vehicle_suffix": plate[-5:],
                        "source_listing":snapshot["source_listing"], "archive_logged_at_ms":at,
                        "r2_selected_at_ms":selected_at,"posted_at_ms":occurred})
            elif snapshots:
                counts[f"{mode}_posted_before_same_cycle_archive"] += 1
        if pending is not None:
            counts[f"{pending[0]}_without_outcome"] += 1
    payload = {"since":timestamp.isoformat(),"cutoff_ms":LIMIT,"definitions":definitions,"profiles":profiles,
               "counts":counts,"archive_status":archive_status,"matched_archive_vehicles":len(archive_by_plate),
               "failed_jobs":failure_notes,"same_cycle_r2_examples":eligible_matches[:3]}
    print("BCAR_R2_CORRELATION "+json.dumps(payload,ensure_ascii=False))


if __name__=="__main__":
    correlate()
