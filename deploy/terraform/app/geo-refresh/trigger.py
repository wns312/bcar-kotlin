"""Coalesce completed collection jobs into serial private GEO releases."""

import os
import time

import boto3
from botocore.exceptions import ClientError

dynamo = boto3.client("dynamodb")
builds = boto3.client("codebuild")
state_key = {"listingId": {"S": "geo-preview:collection"}, "referenceId": {"S": "state"}}


def build_value(build, name, default):
    for entry in build.get("environment", {}).get("environmentVariables", []):
        if entry["name"] == name:
            return int(entry["value"])
    return default


def handler(event, _context):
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
        covered = build_value(last, "GEO_COLLECTION_WATERMARK", -1)
        if last["buildStatus"] == "SUCCEEDED" and covered >= pending:
            return
        if last["buildStatus"] != "SUCCEEDED":
            if time.time() - last["endTime"].timestamp() < 15 * 60:
                return
            if covered >= pending:
                attempt = build_value(last, "GEO_COLLECTION_ATTEMPT", 1) + 1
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
