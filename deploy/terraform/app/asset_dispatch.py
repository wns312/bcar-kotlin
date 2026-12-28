"""Check the same eligibility conditions as DynamoDbAssetCollectionQueue.ready."""

import os
import time

import boto3
from botocore.config import Config

dynamo = boto3.client("dynamodb")
# SubmitJob has no idempotency token. Don't repeat an ambiguous submission in the SDK.
batch = boto3.client("batch", config=Config(retries={"total_max_attempts": 1}))

QUEUES = {
    "photo": ("asset-photo-queue:thebestcar", "asset-incremental", "PHOTO_JOB"),
    "report": ("asset-report-queue:thebestcar", "asset-report-incremental", "REPORT_JOB"),
}


def ready(partition, now_ms):
    request = {
        "TableName": os.environ["REFERENCE_TABLE"],
        "ConsistentRead": True,
        "Select": "COUNT",
        "KeyConditionExpression": "listingId = :queue",
        "FilterExpression": "(attribute_not_exists(retryAfter) OR retryAfter <= :now) AND "
                            "(attribute_not_exists(leaseUntil) OR leaseUntil <= :now)",
        "ExpressionAttributeValues": {":queue": {"S": partition}, ":now": {"N": str(now_ms)}},
        "Limit": 100,
    }
    while True:
        page = dynamo.query(**request)
        if page["Count"]:
            return True
        # DynamoDB filters after reading a page, so a zero count alone isn't conclusive.
        if not page.get("LastEvaluatedKey"):
            return False
        request["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def handler(event, _context):
    partition, name, definition = QUEUES[event["kind"]]
    if not ready(partition, int(time.time() * 1000)):
        print(name, "no ready requests")
        return "idle"

    # The worker still claims each request conditionally before touching any source.
    job = batch.submit_job(jobName=name, jobQueue=os.environ["JOB_QUEUE"], jobDefinition=os.environ[definition])
    print(name, "submitted", job["jobId"])
    return "submitted"
