"""Aggregate evidence only. Trace ambiguous segments without contacting vehicle sites."""

import hashlib
from datetime import datetime
import boto3
from recovery_103 import tb, d, log_index, CHECK


def when(v):
    if not v:
        return "none"
    t = datetime.fromisoformat(v.replace("Z", "+00:00"))
    return "later" if t >= CHECK else d.window(v)


def main():
    if boto3.client("sts").get_caller_identity()["Account"] != "313736530215":
        raise RuntimeError("Account")
    logs = log_index()
    dynamo = boto3.resource("dynamodb", region_name=tb.REGION)
    cars, refs = dynamo.Table(tb.CARS), dynamo.Table(tb.REFS)
    for part in [46, 51]:
        args = dict(
            **tb.segment("no1-kcar", part),
            ConsistentRead=True,
            ProjectionExpression="carNumber,detailPageNum,isActive,assignedAt,uploadedAt,uploadStatus,paid,#d.presentationNumber,#d.presentationsDate,#d.sourceKey,#d.modelYear,#d.tradeType,#d.sellingDealer",
            ExpressionAttributeNames={"#d": "detail"},
        )
        while True:
            page = cars.scan(**args)
            for car in page["Items"]:
                plate = car["carNumber"]
                if not logs.get(plate) and not (
                    car.get("isActive") and d.status(car) == "both_missing"
                ):
                    continue
                listing = "thebestcar:" + car["detailPageNum"]
                ans = refs.get_item(
                    Key={
                        "listingId": "asset-current:" + listing,
                        "referenceId": hashlib.sha256(plate.encode()).hexdigest(),
                    },
                    ProjectionExpression="observedAtMs",
                    ConsistentRead=True,
                )
                curr = ans.get("Item", {}).get("observedAtMs")
                dates = [
                    datetime.fromisoformat(row["collectedAt"].replace("Z", "+00:00"))
                    for row in refs.query(
                        KeyConditionExpression="listingId=:id",
                        ExpressionAttributeValues={":id": listing},
                        ProjectionExpression="carNumber,collectedAt",
                        ConsistentRead=True,
                    )["Items"]
                    if row.get("carNumber") == plate and row.get("collectedAt")
                ]
                detail = car.get("detail") or {}
                source = detail.get("sourceKey")
                date = "".join(
                    x for x in detail.get("presentationsDate", "") if x.isdigit()
                )
                print(
                    "RECOVERY trace",
                    part,
                    car.get("isActive"),
                    d.status(car),
                    source
                    if source in {"carmodoo:" + x for x in tb.SITES}
                    else "legacy",
                    when(car.get("assignedAt")),
                    when(car.get("uploadedAt")),
                    car.get("uploadStatus"),
                    "uploads",
                    [
                        datetime.fromtimestamp(t / 1000, tz=CHECK.tzinfo).strftime(
                            "%H%M"
                        )
                        for t in logs.get(plate, [])
                    ],
                    "earliest",
                    min(dates).strftime("%m%d%H%M") if dates else "-",
                    "current",
                    datetime.fromtimestamp(int(curr) / 1000, tz=CHECK.tzinfo).strftime(
                        "%m%d%H%M"
                    )
                    if curr
                    else "-",
                    "recent",
                    bool(len(date) == 8 and date >= "20261219"),
                    "paid",
                    bool(car.get("paid")),
                )
            if not page.get("LastEvaluatedKey"):
                break
            args["ExclusiveStartKey"] = page["LastEvaluatedKey"]


if __name__ == "__main__":
    main()
