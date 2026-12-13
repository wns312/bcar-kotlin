"""Verify the submitted ZIP pilot and start the archive-only recovery."""

from collections import Counter
import json
from time import monotonic, sleep

import boto3

from geo_attach_inspection_archives import (
    REPORT, SNAPSHOT, connect_storage, matching_references, object_reader, read_verified, snapshot_matches,
)
from geo_preview_release import ID_KEY, PREFIX, current_release, read_body
from geo_refresh_preview import attached_photos, latest_vehicle, listing_for

region = "ap-northeast-2"
cars, refs, s3, bucket = connect_storage(region, "bcar-prod-cars", "bcar-prod-asset-references", "bcar-prod-asset-r2")
batch = boto3.client("batch", region_name=region)
logs = boto3.client("logs", region_name=region)
states = boto3.client("stepfunctions", region_name=region)
read_data = object_reader(s3, bucket)
id_salt = read_body(s3.get_object(Bucket=bucket, Key=ID_KEY))

page = batch.list_jobs(jobQueue="bcar-prod-queue", filters=[{"name":"JOB_NAME","values":["geo-zip-20261213-pilot-*"]}])
pilot_ids = [job["jobId"] for job in page["jobSummaryList"]]
if len(pilot_ids) != 6:
    raise SystemExit("Expected six ZIP pilot jobs from this recovery")
deadline = monotonic() + 350
jobs = []
while monotonic() < deadline:
    jobs = batch.describe_jobs(jobs=pilot_ids)["jobs"]
    if all(job["status"] in {"SUCCEEDED","FAILED"} for job in jobs):
        break
    sleep(10)

counts = Counter()
public_ids = set()
for job in jobs:
    counts[job["status"]] += 1
    container = job.get("container", {})
    number = next(arg.split("=", 1)[1] for arg in container["command"] if arg.startswith("--car-number="))
    car = cars.get_item(Key={"carNumber":number}, ConsistentRead=True).get("Item")
    if not car or not car.get("isActive") or not car.get("detail"):
        continue
    link = car["detail"].get("carCheckSrc") or ""
    rows = list(matching_references(refs, "thebestcar:" + car["detailPageNum"], number, link))
    originals = [row for row in rows if row["type"] == REPORT and row["contentType"] in {"text/html", "application/xhtml+xml"}]
    if len(originals) == 1:
        original = originals[0]
        read_verified(original, read_data)
        if any(row["type"] == SNAPSHOT and snapshot_matches(read_verified(row, read_data), original["sha256"]) for row in rows):
            counts["verified_zip"] += 1
            current = latest_vehicle(cars, car)
            if current and (listing := listing_for(current, attached_photos(current, refs), id_salt)):
                public_ids.add(listing["publicId"])
    if stream := container.get("logStreamName"):
        for event in logs.get_log_events(logGroupName="/aws/batch/bcar-prod", logStreamName=stream, limit=500)["events"]:
            for reason in ("rebuilt inspection view ZIP from R2 original", "source HTTP 400", "source HTTP 404",
                           "invalid_resource_url", "unsupported_resource_url", "invalid_resource_type", "failed validation"):
                if reason in event["message"]:
                    counts[reason] += 1

print("ZIP_PILOT_RESULT " + json.dumps(dict(counts), sort_keys=True), flush=True)
if not counts["verified_zip"]:
    raise SystemExit("No pilot ZIP was successfully verified")

machine = "arn:aws:states:ap-northeast-2:313736530215:stateMachine:bcar-prod-asset-backfill"
run = "prod-geo-zip-repair-20261213"
execution = states.start_execution(stateMachineArn=machine, name=run,
    input=json.dumps({"mode": "vehicle-queue", "assetKind": "inspection-report", "snapshotRepair": True, "runId": run, "maxConcurrency": 2}))
print("ZIP_RECOVERY_STARTED " + execution["executionArn"], flush=True)

deadline = monotonic() + 600
views = 0
while public_ids and monotonic() < deadline:
    release = current_release(s3, bucket)
    views = 0
    for public_id in public_ids:
        report_path = f"reports/{public_id}/index.html"
        car_page = release.routes.get(f"cars/{public_id}/index.html")
        if car_page and report_path in release.routes:
            html = read_body(s3.get_object(Bucket=bucket, Key=f"{PREFIX}/objects/{car_page}"))
            if report_path.removesuffix("index.html").encode() in html:
                views += 1
    if views == len(public_ids):
        break
    sleep(25)
print("ZIP_GEO_PUBLISHED " + json.dumps({"published":views, "eligible_pilots":len(public_ids)}), flush=True)
