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


if __name__ == "__main__":
    main()
