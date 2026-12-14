"""Schedule collection refreshes and drain pending public approval changes."""

import json
import os
import time

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

dynamo = boto3.client("dynamodb")
builds = boto3.client("codebuild")
state_key = {"listingId": {"S": "geo-preview:collection"}, "referenceId": {"S": "state"}}


def build_value(build, name, default):
    for entry in build.get("environment", {}).get("environmentVariables", []):
        if entry["name"] == name:
            return entry["value"]
    return default


def approval_storage():
    config = Config(connect_timeout=2, read_timeout=3, retries={"max_attempts": 1})
    secrets = boto3.client("secretsmanager", config=config)
    value = json.loads(secrets.get_secret_value(SecretId=os.environ["R2_SECRET"])["SecretString"])
    client = boto3.client(
        "s3", region_name="auto", endpoint_url=value["bcar.asset.r2.endpoint"],
        aws_access_key_id=value["bcar.asset.r2.access-key-id"],
        aws_secret_access_key=value["bcar.asset.r2.secret-access-key"],
        config=config.merge(Config(s3={"addressing_style": "path"}, request_checksum_calculation="when_required")),
    )
    return client, value["bcar.asset.r2.bucket"]


def read_state(client, bucket, key):
    try:
        with client.get_object(Bucket=bucket, Key=key)["Body"] as body:
            return json.load(body)
    except ClientError as error:
        if error.response["Error"]["Code"] in ("404", "NoSuchKey", "NotFound"):
            return {}
        raise


def reconcile_approvals(client, bucket, project):
    # The conditional manifest write is also the durable queue entry. Only
    # the newest revision needs a release, even after several quick edits.
    try:
        manifest = client.head_object(Bucket=bucket, Key="geo-public/approvals.json")
    except ClientError as error:
        if error.response["Error"]["Code"] in ("404", "NoSuchKey", "NotFound"):
            return
        raise
    revision = manifest["ETag"].strip('"')
    progress_key = f"geo-public/progress/{revision}.json"
    pointer = read_state(client, bucket, "geo-public/inventory/current.json")
    if pointer.get("approvalRevision") == revision:
        return

    recent = builds.list_builds_for_project(projectName=project).get("ids", [])
    attempt = 1
    if recent:
        last = builds.batch_get_builds(ids=recent[:1])["builds"][0]
        if not last["buildComplete"]:
            return
        if build_value(last, "GEO_APPROVAL_REVISION", None) == revision:
            attempt = int(build_value(last, "GEO_APPROVAL_ATTEMPT", 1)) + 1
            if attempt > 3:
                # Also covers failures before the publisher starts (e.g. provisioning).
                if read_state(client, bucket, progress_key).get("stage") != "failed":
                    record_progress(client, bucket, progress_key, "failed", attempt - 1)
                return
    record_progress(client, bucket, progress_key, "starting", attempt)
    build = builds.start_build(
        projectName=project,
        environmentVariablesOverride=[
            {"name": "GEO_APPROVAL_REVISION", "value": revision, "type": "PLAINTEXT"},
            {"name": "GEO_APPROVAL_ATTEMPT", "value": str(attempt), "type": "PLAINTEXT"},
        ],
    )
    print("Started approval release", build["build"]["id"], "attempt", attempt)


def record_progress(client, bucket, key, stage, attempt):
    status = {"stage": stage, "attempt": attempt, "at": int(time.time() * 1000)}
    client.put_object(
        Bucket=bucket, Key=key, Body=json.dumps(status).encode(), ContentType="application/json", CacheControl="no-store",
    )


def handler(event, _context):
    if event.get("source") == "bcar.approvals":
        client, bucket = approval_storage()
        return reconcile_approvals(client, bucket, os.environ["APPROVAL_PROJECT"])

    table = os.environ["REFERENCE_TABLE"]
    project = os.environ["BUILD_PROJECT"]
    if event.get("source") == "aws.batch":
        stopped = event["detail"].get("stoppedAt")
        if not isinstance(stopped, int) or stopped <= 0:
            raise ValueError("Terminal collection event has no completion time")
        try:
            dynamo.update_item(
                TableName=table, Key=state_key,
                UpdateExpression="SET collectionWatermark = :stopped",
                ConditionExpression="attribute_not_exists(collectionWatermark) OR collectionWatermark < :stopped",
                ExpressionAttributeValues={":stopped": {"N": str(stopped)}},
            )
        except ClientError as error:
            if error.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
        return

    marker = dynamo.get_item(TableName=table, Key=state_key, ConsistentRead=True).get("Item", {})
    pending = int(marker.get("collectionWatermark", {}).get("N", "0"))
    recent = builds.list_builds_for_project(projectName=project).get("ids", [])
    attempt = 1
    if recent:
        last = builds.batch_get_builds(ids=recent[:1])["builds"][0]
        if not last["buildComplete"]:
            return
        covered = int(build_value(last, "GEO_COLLECTION_WATERMARK", -1))
        if last["buildStatus"] == "SUCCEEDED" and covered >= pending:
            return
        if last["buildStatus"] != "SUCCEEDED":
            if time.time() - last["endTime"].timestamp() < 15 * 60:
                return
            if covered >= pending:
                attempt = int(build_value(last, "GEO_COLLECTION_ATTEMPT", 1)) + 1
                if attempt > 3:
                    return
    build = builds.start_build(
        projectName=project,
        environmentVariablesOverride=[
            {"name": "GEO_COLLECTION_WATERMARK", "value": str(pending), "type": "PLAINTEXT"},
            {"name": "GEO_COLLECTION_ATTEMPT", "value": str(attempt), "type": "PLAINTEXT"},
        ],
    )
    print("Started GEO refresh", build["build"]["id"])
