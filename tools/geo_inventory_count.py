"""Read the remaining recovery queue and active private GEO counts."""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import re

import boto3
from boto3.dynamodb.conditions import Key

from geo_attach_inspection_archives import connect_storage
from geo_preview_release import POINTER, PREFIX, read_body

REGION = "ap-northeast-2"
RUN = "prod-asset-repair-20261211"
PROJECT = "bcar-prod-geo-refresh"
EXECUTION = f"arn:aws:states:{REGION}:313736530215:execution:bcar-prod-asset-backfill:{RUN}"
NOW = datetime.now(timezone.utc)


def recovery():
    refs = boto3.resource("dynamodb", region_name=REGION).Table("bcar-prod-asset-references")
    state = boto3.client("stepfunctions", region_name=REGION).describe_execution(executionArn=EXECUTION)
    queues = {}
    for kind in ("photos", "inspection_report"):
        options = {
            "KeyConditionExpression": Key("listingId").eq(f"asset-vehicle-queue:{kind}:{RUN}"),
            "ProjectionExpression": "leaseUntil,retryAfter",
            "ConsistentRead": True,
        }
        counts = Counter()
        while True:
            response = refs.query(**options)
            for row in response.get("Items", []):
                stamp = int(NOW.timestamp() * 1000)
                lease = row.get("leaseUntil", 0) > stamp
                pending = row.get("retryAfter", 0) > stamp
                counts["leased" if lease else "retry_wait" if pending else "ready"] += 1
            cursor = response.get("LastEvaluatedKey")
            if not cursor:
                break
            options["ExclusiveStartKey"] = cursor
        queues[kind] = dict(counts)
    return {"status": state["status"], "queues": queues}


def publication():
    _, _, r2, bucket = connect_storage(REGION, "bcar-prod-cars", "bcar-prod-asset-references", "bcar-prod-asset-r2")
    head = json.loads(read_body(r2.get_object(Bucket=bucket, Key=POINTER)))
    def get_index(digest):
        return json.loads(read_body(r2.get_object(Bucket=bucket, Key=f"{PREFIX}/objects/{digest}")))
    with ThreadPoolExecutor(max_workers=24) as pool:
        paths = {path for index in pool.map(get_index, head["routes"].values()) for path in index}
    listings = sum(bool(re.fullmatch(r"cars/v[a-f0-9]{21}/index\.html", path)) for path in paths)
    reports = sum(bool(re.fullmatch(r"reports/v[a-f0-9]{21}/index\.html", path)) for path in paths)
    codebuild = boto3.client("codebuild", region_name=REGION)
    ids = codebuild.list_builds_for_project(projectName=PROJECT)["ids"][:8]
    builds = sorted(codebuild.batch_get_builds(ids=ids)["builds"], key=lambda job: job["startTime"], reverse=True)
    last_success = next((job for job in builds if job["buildStatus"] == "SUCCEEDED"), None)
    return {
        "listings": listings, "zip_views": reports, "without_zip_view": listings - reports,
        "latest_build": builds[0]["buildStatus"],
        "latest_success": last_success["endTime"].isoformat() if last_success else None,
        "latest_success_automatic": bool(last_success and "geo-refresh-trigger" in last_success.get("initiator", "")),
    }


with ThreadPoolExecutor(max_workers=2) as pool:
    data = {"at": NOW.isoformat(), **dict(zip(("recovery", "geo"), pool.map(lambda function: function(), (recovery, publication))))}
print("BCAR_REMAINING " + json.dumps(data, sort_keys=True))
