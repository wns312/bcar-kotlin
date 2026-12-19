"""Read just the two queue keys at the time of the earlier inventory check.
Only the temporary table created by this process can be removed.
"""

from datetime import datetime, timezone
import os, secrets, time
import boto3
from botocore.exceptions import ClientError
from trace_time import candidates
from recovery_103 import CHECK, tb

PREFIX = "bcar-geo103-lookup-"
REGION = tb.REGION


def item(client, table, car):
    return client.get_item(
        TableName=table,
        Key={
            "listingId": {"S": "asset-photo-queue:thebestcar"},
            "referenceId": {"S": car["carNumber"]},
        },
        ConsistentRead=True,
        ProjectionExpression="sourceListingId,generation,photoListHash",
    ).get("Item", {})


def same_request(now, old, car):
    return (
        now.get("sourceListingId", {}).get("S") == "thebestcar:" + car["detailPageNum"]
        and bool(now.get("generation", {}).get("S"))
        and bool(now.get("photoListHash", {}).get("S"))
        and now == old
    )


def owned(info, source, name, table_id):
    return (
        name.startswith(PREFIX)
        and name != tb.REFS
        and name != tb.CARS
        and info["TableName"] == name
        and info["TableId"] == table_id
        and info.get("RestoreSummary", {}).get("SourceTableArn") == source
    )


def main():
    if (
        boto3.client("sts", region_name=REGION).get_caller_identity()["Account"]
        != "313736530215"
    ):
        raise RuntimeError("Account")
    rows = list(candidates())
    if len(rows) != 2 or sorted(len(detail["images"]) for _, detail, _ in rows) != [
        18,
        20,
    ]:
        raise RuntimeError("Changed cohort")
    client = boto3.client("dynamodb", region_name=REGION)
    source = client.describe_table(TableName=tb.REFS)["Table"]
    if source["TableSizeBytes"] > 500_000_000 or source.get("SSEDescription", {}).get(
        "KMSMasterKeyArn"
    ):
        raise RuntimeError("Unexpected source settings")
    name = PREFIX + os.environ["GITHUB_RUN_ID"] + "-" + secrets.token_hex(6)
    print("RECOVERY temporary lookup", name, flush=True)
    restored = client.restore_table_to_point_in_time(
        SourceTableName=tb.REFS,
        TargetTableName=name,
        RestoreDateTime=CHECK,
        BillingModeOverride="PAY_PER_REQUEST",
    )["TableDescription"]
    table_id = restored["TableId"]
    try:
        client.get_waiter("table_exists").wait(
            TableName=name, WaiterConfig={"Delay": 10, "MaxAttempts": 150}
        )
        info = client.describe_table(TableName=name)["Table"]
        if not owned(info, source["TableArn"], name, table_id):
            raise RuntimeError("Unexpected restoration provenance")
        for car, detail, _ in rows:
            old = item(client, name, car)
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
        client.get_waiter("table_exists").wait(
            TableName=name, WaiterConfig={"Delay": 10, "MaxAttempts": 50}
        )
        info = client.describe_table(TableName=name)["Table"]
        if not owned(info, source["TableArn"], name, table_id):
            raise RuntimeError("Temporary table identity mismatch")
        client.delete_table(TableName=name)
        client.get_waiter("table_not_exists").wait(
            TableName=name, WaiterConfig={"Delay": 5, "MaxAttempts": 60}
        )
        print("RECOVERY temporary table removed")


if __name__ == "__main__":
    main()
