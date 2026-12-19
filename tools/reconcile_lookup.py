"""Confirm the specific temporary lookup by creation request and time before cleanup."""

from datetime import datetime, timezone
import json
import boto3
from botocore.exceptions import ClientError
from queue_check_103 import tb, item, candidates, same_request, CHECK

NAME = "bcar-geo103-lookup-50449851923-5e861e208527"
START = datetime.fromisoformat("2026-12-19T05:37:37+00:00")
END = datetime.fromisoformat("2026-12-19T05:39:00+00:00")


def main():
    if boto3.client("sts").get_caller_identity()["Account"] != "313736530215":
        raise RuntimeError("Account mismatch")
    client = boto3.client("dynamodb", region_name=tb.REGION)
    source = client.describe_table(TableName=tb.REFS)["Table"]
    info = client.describe_table(TableName=NAME)["Table"]
    summary = info.get("RestoreSummary", {})
    correct_time = bool(
        summary.get("RestoreDateTime")
        and abs((summary["RestoreDateTime"] - CHECK).total_seconds()) < 2
    )
    correct_source = summary.get("SourceTableArn") == source["TableArn"]
    print(
        "RECOVERY provenance",
        info["CreationDateTime"].isoformat(),
        info["TableStatus"],
        list(summary),
        correct_time,
        correct_source,
        "source present",
        bool(summary.get("SourceTableArn")),
        "time",
        str(summary.get("RestoreDateTime")),
        "schema",
        info["KeySchema"] == source["KeySchema"],
    )
    created = False
    try:
        events = boto3.client("cloudtrail", region_name=tb.REGION).lookup_events(
            LookupAttributes=[
                dict(
                    AttributeKey="EventName", AttributeValue="RestoreTableToPointInTime"
                )
            ],
            StartTime=START,
            EndTime=END,
        )
        for event in events["Events"]:
            doc = json.loads(event["CloudTrailEvent"])
            params = doc.get("requestParameters") or {}
            if params.get("targetTableName") != NAME:
                continue
            created = (
                not doc.get("errorCode")
                and params.get("sourceTableName") == tb.REFS
                and doc.get("eventSource") == "dynamodb.amazonaws.com"
            )
            print("RECOVERY creation confirmed", created)
    except ClientError as e:
        print("RECOVERY creation event", e.response["Error"]["Code"])
    if not (
        info["TableName"] == NAME
        and info["TableArn"] == source["TableArn"].rsplit("/", 1)[0] + "/" + NAME
        and NAME not in [tb.REFS, tb.CARS]
        and START <= info["CreationDateTime"] <= END
        and info["KeySchema"] == source["KeySchema"]
        and (created or (correct_source and correct_time))
    ):
        raise RuntimeError("Temporary resource identity not established")
    try:
        for car, detail, _ in candidates():
            old = item(client, NAME, car)
            now = item(client, tb.REFS, car)
            print(
                "RECOVERY prior queue",
                len(detail["images"]),
                "photos existed",
                bool(old),
                "same request",
                same_request(now, old, car),
            )
    finally:
        latest = client.describe_table(TableName=NAME)["Table"]
        if (
            latest["TableId"] != info["TableId"]
            or latest["TableArn"] != info["TableArn"]
        ):
            raise RuntimeError("Resource changed")
        client.delete_table(TableName=NAME)
        client.get_waiter("table_not_exists").wait(
            TableName=NAME, WaiterConfig={"Delay": 4, "MaxAttempts": 60}
        )
        print("RECOVERY temporary table removed")


if __name__ == "__main__":
    main()
