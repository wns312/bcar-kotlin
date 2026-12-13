"""Run a bounded production ZIP-only pilot and verify the resulting private objects."""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from itertools import islice
from hashlib import sha256
import json
from time import monotonic, sleep

import boto3
from bs4 import BeautifulSoup
from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError
from geo_attach_inspection_archives import (
    REPORT, SNAPSHOT, connect_storage, matching_references, object_reader, read_verified, snapshot_matches,
)
from geo_preview_release import ID_KEY, PREFIX, current_release, read_body
from geo_refresh_preview import attached_photos, eligible_rows, latest_vehicle, listing_for, read_pages

region = "ap-northeast-2"
cars, refs, s3, bucket = connect_storage(region, "bcar-prod-cars", "bcar-prod-asset-references", "bcar-prod-asset-r2")
batch = boto3.client("batch", region_name=region)
logs = boto3.client("logs", region_name=region)
read_data = object_reader(s3, bucket)
id_salt = read_body(s3.get_object(Bucket=bucket, Key=ID_KEY))

def history(car):
    source_id = "thebestcar:" + car["detailPageNum"]
    link = car["detail"].get("carCheckSrc") or ""
    return list(matching_references(refs, source_id, car["carNumber"], link))

def candidate(car):
    link = car["detail"].get("carCheckSrc") or ""
    if not link.startswith("https://ck.carmodoo.com/carCheck/carmodooPrint.do?"):
        return None
    rows = history(car)
    originals = [row for row in rows if row["type"] == REPORT]
    if len(originals) != 1 or originals[0]["contentType"] not in {"text/html", "application/xhtml+xml"}:
        return None
    if any(row["type"] == SNAPSHOT for row in rows):
        return None
    original = originals[0]
    dom = BeautifulSoup(read_verified(original, read_data), "html.parser")
    images = [image.get("src", "").rstrip() for image in dom.select("img[src]")]
    labels = set()
    if any(" " in image for image in images):
        labels.add("space")
    if any(image.lower().endswith(".gif") for image in images):
        labels.add("gif")
    if not labels:
        return None
    latest = latest_vehicle(cars, car)
    if not latest or (listing := listing_for(latest, attached_photos(latest, refs), id_salt)) is None:
        return None
    return car, original["sha256"], labels, listing["publicId"]

picks = []
candidates = eligible_rows(cars, ())
with ThreadPoolExecutor(max_workers=10) as pool:
    while len(picks) < 6 and (group := list(islice(candidates, 100))):
        for item in pool.map(candidate, group):
            if item is not None:
                picks.append(item)
                if len(picks) == 6:
                    break
if len(picks) != 6:
    raise SystemExit("Insufficient verified pilot candidates")

def verified_photo_count(car):
    found = 0
    for _, row in attached_photos(car, refs):
        try:
            stored = s3.head_object(Bucket=bucket, Key=row["objectKey"])
        except ClientError as error:
            if error.response["Error"]["Code"] not in {"404", "NotFound", "NoSuchKey"}:
                raise
            continue
        if stored["ContentLength"] > 0 and stored["Metadata"].get("sha256") == row["sha256"]:
            if sha256(read_data(row["objectKey"])).hexdigest() == row["sha256"]:
                found += 1
    return found

photos_run = "prod-asset-repair-20261211"
photos_key = "asset-vehicle-queue:photos:" + photos_run
previous = list(read_pages(refs.query, KeyConditionExpression=Key("listingId").eq(photos_key), ConsistentRead=True))
photo_cars = {
    number: verified_photo_count(car)
    for row in previous
    if (number := row.get("carNumber") or row.get("referenceId"))
    if (car := cars.get_item(Key={"carNumber":number}, ConsistentRead=True).get("Item")) and car.get("detail")
}
ecr = boto3.client("ecr", region_name=region)
states = boto3.client("stepfunctions", region_name=region)
machine = "arn:aws:states:ap-northeast-2:313736530215:stateMachine:bcar-prod-asset-backfill"
expected_image_tag = "4d849da9b7106e346aa5779fafe1c1bf8532c90f"
deadline = monotonic() + 450
while monotonic() < deadline:
    tags = ecr.describe_images(repositoryName="bcar-prod", imageIds=[{"imageTag":"latest"}])["imageDetails"][0]["imageTags"]
    definition = json.loads(states.describe_state_machine(stateMachineArn=machine)["definition"])
    if expected_image_tag in tags and any("snapshotRepair" in choice["Condition"] for choice in definition["States"]["ValidateQueueInput"]["Choices"]):
        break
    sleep(12)
else:
    raise SystemExit("Production image and state machine did not become ready")

if previous:
    photo_id = batch.submit_job(jobName="geo-photos-20261213-repair", jobQueue="bcar-prod-queue",
        jobDefinition="bcar-prod-asset-shard-job", containerOverrides={"command": [
            "--job=asset-sync", "--next=false", "--asset-queue-worker=" + photos_run,
            "--bcar.asset.vehicle-source.base-uri=https://thebestcar.kr/car/carView.html",
            "--bcar.asset.vehicle-source.allowed-image-hosts[0]=image.carmodoo.com"
        ]})["jobId"]
    print("PHOTO_RECOVERY_SUBMITTED " + photo_id, flush=True)

submitted = {}
for index, pick in enumerate(picks, start=1):
    car = pick[0]
    job_id = batch.submit_job(jobName=f"geo-zip-20261213-pilot-{index}", jobQueue="bcar-prod-queue",
        jobDefinition="bcar-prod-asset-sync-job", containerOverrides={"command": [
            "--job=asset-sync", "--next=false", "--asset-inspection-report=true", "--asset-repair=true",
            "--asset-snapshot-repair=true", "--car-number=" + car["carNumber"]
        ]})["jobId"]
    submitted[job_id] = pick
print("ZIP_PILOT_SUBMITTED " + json.dumps(list(submitted)), flush=True)
deadline = monotonic() + 470
jobs = []
while monotonic() < deadline:
    jobs = batch.describe_jobs(jobs=list(submitted))["jobs"]
    if len(jobs) == len(submitted) and all(job["status"] in {"SUCCEEDED", "FAILED"} for job in jobs):
        break
    sleep(9)

counts = Counter(job["status"] for job in jobs)
verified = Counter()
published_candidates = set()
for job in jobs:
    car, digest, labels, public_id = submitted[job["jobId"]]
    for row in history(car):
        if row["type"] == SNAPSHOT and snapshot_matches(read_verified(row, read_data), digest):
            verified.update({"rebuilt": 1, **{key: 1 for key in labels}})
            published_candidates.add(public_id)
            break
    stream = job.get("container", {}).get("logStreamName")
    if stream:
        for event in logs.get_log_events(logGroupName="/aws/batch/job", logStreamName=stream, limit=500)["events"]:
            line = event["message"]
            for known in ("snapshot incomplete (source HTTP 404)", "snapshot incomplete (source HTTP 400)", "unsupported_resource_url",
                "invalid_resource_url", "invalid_resource_type", "inspection report failed validation", "rebuilt inspection view ZIP from R2 original"):
                if known in line:
                    counts[known] += 1

print("ZIP_PILOT_RESULT " + json.dumps({"jobs": dict(counts), "verified": dict(verified)}, sort_keys=True), flush=True)
rows_now = list(read_pages(refs.query, KeyConditionExpression=Key("listingId").eq(photos_key), ConsistentRead=True))
photo_new = 0
for number, count in photo_cars.items():
    car = cars.get_item(Key={"carNumber":number}, ConsistentRead=True).get("Item")
    if car and car.get("detail"):
        photo_new += max(0, verified_photo_count(car) - count)
print("PHOTO_PILOT_PROGRESS " + json.dumps({"queue_before":len(previous), "queue_after":len(rows_now), "verified_new_photos":photo_new}), flush=True)
if verified["rebuilt"] == 0:
    raise SystemExit("No ZIP verified")


run = "prod-geo-zip-repair-20261213"
execution = states.start_execution(stateMachineArn=machine, name=run,
    input=json.dumps({"mode": "vehicle-queue", "assetKind": "inspection-report", "snapshotRepair": True, "runId": run, "maxConcurrency": 2}))
print("ZIP_RECOVERY_STARTED " + execution["executionArn"], flush=True)

deadline = monotonic() + 700
while monotonic() < deadline:
    release = current_release(s3, bucket)
    views = 0
    for public_id in published_candidates:
        report_path = f"reports/{public_id}/index.html"
        car_page = release.routes.get(f"cars/{public_id}/index.html")
        if car_page and report_path in release.routes:
            html = read_body(s3.get_object(Bucket=bucket, Key=f"{PREFIX}/objects/{car_page}"))
            if report_path.removesuffix("index.html").encode() in html:
                views += 1
    if views:
        print("ZIP_GEO_PUBLISHED " + json.dumps({"published":views,"pilot_zip_count":len(published_candidates)}), flush=True)
        break
    sleep(30)
else:
    print("ZIP_GEO_PUBLISHED " + json.dumps({"published":0,"pilot_zip_count":len(published_candidates)}), flush=True)
