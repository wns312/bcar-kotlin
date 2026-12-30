"""Schedule collection refreshes and drain pending public approval changes."""

import hashlib
import hmac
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


def reconcile_approvals(client, bucket, project, completed_id=None):
    # The conditional manifest write is also the durable queue entry. Only
    # the newest revision needs a release, even after several quick edits.
    try:
        manifest = client.head_object(Bucket=bucket, Key="geo-public/approvals.json")
    except ClientError as error:
        if error.response["Error"]["Code"] in ("404", "NoSuchKey", "NotFound"):
            return "empty"
        raise
    revision = manifest["ETag"].strip('"')
    progress_key = f"geo-public/progress/{revision}.json"
    pointer = read_state(client, bucket, "geo-public/inventory/current.json")
    if pointer.get("approvalRevision") == revision:
        return "current"

    recent = builds.list_builds_for_project(projectName=project).get("ids", [])
    attempt = 1
    if recent:
        last = builds.batch_get_builds(ids=recent[:1])["builds"][0]
        if not last["buildComplete"]:
            if completed_id and last["id"] == completed_id:
                # CodeBuild's read API can lag behind its terminal event.
                raise RuntimeError("Waiting for the terminal CodeBuild state")
            return "busy"
        if build_value(last, "GEO_APPROVAL_REVISION", None) == revision:
            attempt = int(build_value(last, "GEO_APPROVAL_ATTEMPT", 1)) + 1
            if attempt > 3:
                # Also covers failures before the publisher starts (e.g. provisioning).
                if read_state(client, bucket, progress_key).get("stage") != "failed":
                    record_progress(client, bucket, progress_key, "failed", attempt - 1)
                return "failed"
    record_progress(client, bucket, progress_key, "starting", attempt)
    build = builds.start_build(
        projectName=project,
        idempotencyToken=hashlib.sha256(f"{project}:{revision}:{attempt}".encode()).hexdigest(),
        environmentVariablesOverride=[
            {"name": "GEO_APPROVAL_REVISION", "value": revision, "type": "PLAINTEXT"},
            {"name": "GEO_APPROVAL_ATTEMPT", "value": str(attempt), "type": "PLAINTEXT"},
        ],
    )
    print("Started approval release", build["build"]["id"], "attempt", attempt)
    return "started"


def record_progress(client, bucket, key, stage, attempt):
    status = {"stage": stage, "attempt": attempt, "at": int(time.time() * 1000)}
    client.put_object(
        Bucket=bucket, Key=key, Body=json.dumps(status).encode(), ContentType="application/json", CacheControl="no-store",
    )


def notify_approvals(event):
    expected = os.environ.get("APPROVAL_AUTH_SHA256", "")
    authorization = (event.get("headers") or {}).get("authorization", "")
    digest = hashlib.sha256(authorization.encode()).hexdigest()
    if (
        event.get("routeKey") != "POST /approvals"
        or not authorization.startswith("Bearer ")
        or not hmac.compare_digest(digest, expected)
    ):
        return {"statusCode": 403, "body": ""}

    client, bucket = approval_storage()
    result = reconcile_approvals(client, bucket, os.environ["APPROVAL_PROJECT"])
    receipt = {"result": result, "receivedAt": int(time.time() * 1000)}
    client.put_object(
        Bucket=bucket, Key="geo-public/progress/last-notification.json", Body=json.dumps(receipt).encode(),
        ContentType="application/json", CacheControl="no-store",
    )
    return {"statusCode": 204, "body": ""}


def handler(event, _context):
    if "requestContext" in event:
        return notify_approvals(event)
    if event.get("source") == "aws.codebuild":
        detail = event["detail"]
        project = os.environ["APPROVAL_PROJECT"]
        if detail["project-name"] != project or detail["build-status"] not in (
            "SUCCEEDED", "FAILED", "FAULT", "STOPPED", "TIMED_OUT",
        ):
            return
        completed_id = detail["build-id"].split(":build/")[-1]
        client, bucket = approval_storage()
        return reconcile_approvals(client, bucket, project, completed_id)
    if event.get("source") not in ("aws.batch", "aws.events"):
        return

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
        # Timer retries may observe the same collection before CodeBuild lists its new build.
        idempotencyToken=hashlib.sha256(f"{project}:{pending}:{attempt}".encode()).hexdigest(),
        environmentVariablesOverride=[
            {"name": "GEO_COLLECTION_WATERMARK", "value": str(pending), "type": "PLAINTEXT"},
            {"name": "GEO_COLLECTION_ATTEMPT", "value": str(attempt), "type": "PLAINTEXT"},
        ],
    )
    print("Started GEO refresh", build["build"]["id"])
