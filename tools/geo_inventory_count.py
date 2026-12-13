"""Recover only missing approved pictures for the existing five deferred rows."""

from collections import Counter
from hashlib import sha256
import json
from time import monotonic, sleep, time

import boto3
from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError

from geo_attach_inspection_archives import connect_storage, object_reader
from geo_refresh_preview import attached_photos, read_pages

region = "ap-northeast-2"
cars, refs, s3, bucket = connect_storage(region, "bcar-prod-cars", "bcar-prod-asset-references", "bcar-prod-asset-r2")
read_data = object_reader(s3, bucket)
batch = boto3.client("batch", region_name=region)
ecr = boto3.client("ecr", region_name=region)

def photo_refs(car):
    checked = set()
    for order, row in attached_photos(car, refs):
        try:
            data = read_data(row["objectKey"])
        except ClientError as error:
            if error.response["Error"]["Code"] not in {"404", "NotFound", "NoSuchKey"}:
                raise
            continue
        if sha256(data).hexdigest() == row["sha256"]:
            checked.add((order, row["sha256"]))
    return checked

deadline = monotonic() + 510
while monotonic() < deadline:
    tags = ecr.describe_images(repositoryName="bcar-prod", imageIds=[{"imageTag":"latest"}])["imageDetails"][0]["imageTags"]
    if "4d849da9b7106e346aa5779fafe1c1bf8532c90f" in tags:
        break
    sleep(10)
else:
    raise SystemExit("Repair image not active")

queue = "asset-vehicle-queue:photos:prod-asset-repair-20261211"
rows = list(read_pages(refs.query, KeyConditionExpression=Key("listingId").eq(queue), ConsistentRead=True))
if len(rows) > 5:
    raise SystemExit("Queue is larger than the approved remaining group")
jobs = {}
for row in rows:
    now = int(time() * 1000)
    if row.get("leaseUntil", 0) > now or row.get("retryAfter", 0) < now + 180_000:
        continue
    number = row.get("carNumber") or row["referenceId"]
    car = cars.get_item(Key={"carNumber":number}, ConsistentRead=True).get("Item")
    if not car or not car.get("isActive") or not car.get("detail"):
        continue
    before = photo_refs(car)
    job = batch.submit_job(jobName=f"geo-photos-20261213-direct-{len(jobs) + 1}", jobQueue="bcar-prod-queue",
        jobDefinition="bcar-prod-asset-sync-job", containerOverrides={"command": [
            "--job=asset-sync", "--next=false", "--asset-repair=true",
            "--bcar.asset.vehicle-source.base-uri=https://thebestcar.kr/car/carView.html",
            "--bcar.asset.vehicle-source.allowed-image-hosts[0]=image.carmodoo.com",
            "--car-number=" + number]})
    jobs[job["jobId"]] = number, car["detailPageNum"], before
print("PHOTO_DIRECT_SUBMITTED " + json.dumps({"queue":len(rows),"jobs":len(jobs)}), flush=True)

deadline = monotonic() + 430
while jobs and monotonic() < deadline:
    statuses = Counter(job["status"] for job in batch.describe_jobs(jobs=list(jobs))["jobs"])
    if statuses["SUCCEEDED"] + statuses["FAILED"] == len(jobs):
        break
    sleep(8)
else:
    statuses = Counter(job["status"] for job in batch.describe_jobs(jobs=list(jobs))["jobs"]) if jobs else Counter()
added = 0
for number, listing, before in jobs.values():
    car = cars.get_item(Key={"carNumber":number}, ConsistentRead=True).get("Item")
    if car and car.get("detail") and car.get("detailPageNum") == listing:
        added += len(photo_refs(car) - before)
print("PHOTO_DIRECT_RESULT " + json.dumps({"statuses":dict(statuses), "new_verified_photos":added}, sort_keys=True), flush=True)
