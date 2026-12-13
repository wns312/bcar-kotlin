"""Report operational progress and private GEO counts without listing IDs."""

from collections import Counter
from datetime import datetime, timezone
import json
import re

import boto3
from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError

from geo_attach_inspection_archives import connect_storage
from geo_preview_release import current_release
from geo_refresh_preview import read_pages

region = "ap-northeast-2"
account = "313736530215"
photo_run = "prod-asset-repair-20261211"
zip_run = "prod-geo-zip-repair-20261213"
cars, refs, r2, bucket = connect_storage(region, "bcar-prod-cars", "bcar-prod-asset-references", "bcar-prod-asset-r2")
state = boto3.client("stepfunctions", region_name=region)
batch = boto3.client("batch", region_name=region)
logs = boto3.client("logs", region_name=region)
build = boto3.client("codebuild", region_name=region)
now = int(datetime.now(timezone.utc).timestamp() * 1000)

def summary(run, kind):
    arn = f"arn:aws:states:{region}:{account}:execution:bcar-prod-asset-backfill:{run}"
    try:
        info = state.describe_execution(executionArn=arn)["status"]
    except ClientError as error:
        if error.response["Error"]["Code"] != "ExecutionDoesNotExist":
            raise
        info = "NOT_STARTED"
    key = f"asset-vehicle-queue:{kind}:{run}"
    rows = read_pages(refs.query, KeyConditionExpression=Key("listingId").eq(key), ProjectionExpression="retryAfter,leaseUntil", ConsistentRead=True)
    pending = Counter("leased" if row.get("leaseUntil", 0) > now else "retrying" if row.get("retryAfter", 0) > now else "ready" for row in rows)
    return {"execution":info, "queue":dict(pending)}

def batch_counts(pattern):
    paginator = batch.get_paginator("list_jobs")
    rows = [item for page in paginator.paginate(jobQueue="bcar-prod-queue", filters=[{"name":"JOB_NAME", "values":[pattern]}]) for item in page["jobSummaryList"]]
    if not rows:
        return {}
    results = {"jobs": Counter(), "photo_log": Counter(), "zip_log": Counter()}
    job_ids = [item["jobId"] for item in rows]
    jobs = [
        job
        for start in range(0, len(job_ids), 100)
        for job in batch.describe_jobs(jobs=job_ids[start:start + 100])["jobs"]
    ]
    for job in jobs:
        results["jobs"][job["status"]] += 1
        stream = job.get("container", {}).get("logStreamName")
        if not stream:
            continue
        token = None
        while True:
            request = {"logGroupName":"/aws/batch/bcar-prod", "logStreamName":stream, "startFromHead":True}
            if token:
                request["nextToken"] = token
            try:
                page = logs.get_log_events(**request)
            except logs.exceptions.ResourceNotFoundException:
                break
            for event in page["events"]:
                entry = event["message"]
                if match := re.search(r"scanned \d+ rows, archived (\d+) images .*?, (\d+) missing at source, (\d+) URLs outside the allowlist", entry):
                    for field, amount in zip(("saved", "missing", "excluded"), match.groups()):
                        results["photo_log"][field] += int(amount)
                if match := re.search(r"(\d+) non-photo responses at photo URLs", entry):
                    results["photo_log"]["non_photo"] += int(match.group(1))
                if "rebuilt inspection view ZIP from R2 original" in entry:
                    results["zip_log"]["rebuilt"] += 1
                for reason in ("source HTTP 404", "source HTTP 400", "unsupported_resource_url", "invalid_resource_url", "invalid_resource_type"):
                    if f"snapshot incomplete ({reason})" in entry:
                        results["zip_log"][reason] += 1
            next_token = page.get("nextForwardToken")
            if next_token == token:
                break
            token = next_token
    return {name:dict(counts) for name, counts in results.items() if counts}

release = current_release(r2, bucket)
report_count = sum(bool(re.fullmatch(r"reports/v[a-f0-9]{21}/index\.html", url)) for url in release.routes)
listing_count = sum(bool(re.fullmatch(r"cars/v[a-f0-9]{21}/index\.html", url)) for url in release.routes)
ids = build.list_builds_for_project(projectName="bcar-prod-geo-refresh")["ids"][:5]
builds = sorted(build.batch_get_builds(ids=ids)["builds"], key=lambda job:job["startTime"], reverse=True)
latest_success = next((item for item in builds if item["buildStatus"] == "SUCCEEDED"), None)
data = {"photo":summary(photo_run, "photos"), "zip":summary(zip_run, "inspection_report"),
        "photo_worker":batch_counts("geo-photos-20261213-repair"),
        "photo_targeted":batch_counts("geo-photos-20261213-direct-*"),
        "zip_pilot":batch_counts("geo-zip-20261213-pilot-*"),
        "zip_workers":batch_counts("bcar-prod-asset-backfill-prod-geo-zip-repair-20261213-*"),
        "GEO":{"listings":listing_count, "zip_views":report_count, "latest_build":builds[0]["buildStatus"],
               "latest_success":latest_success["endTime"].isoformat() if latest_success else None}}
print("RECOVERY_PROGRESS " + json.dumps(data, sort_keys=True), flush=True)
