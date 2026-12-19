"""Read historical references in memory, reporting relative times only."""

import re
from datetime import datetime
import boto3
from recovery_103 import tb, d, CHECK


def candidates():
    db = boto3.resource("dynamodb", region_name=tb.REGION)
    cars, refs = db.Table(tb.CARS), db.Table(tb.REFS)
    _, rows = d.scan((46, "no1-kcar"))
    for _, _, car in rows:
        if d.profile(46, "no1-kcar", car)[6:9] != ("mirror", "none", "none"):
            continue
        current = cars.get_item(
            Key={"carNumber": car["carNumber"]},
            ConsistentRead=True,
            ProjectionExpression="detailPageNum,#d.images,#d.carCheckSrc,#d.presentationsDate",
            ExpressionAttributeNames={"#d": "detail"},
        )["Item"]
        if current["detailPageNum"] != car["detailPageNum"]:
            continue
        evidence = []
        for kind in ("photo", "report"):
            item = refs.get_item(
                Key={
                    "listingId": f"asset-{kind}-queue:thebestcar",
                    "referenceId": car["carNumber"],
                },
                ConsistentRead=True,
                ProjectionExpression="sourceListingId,retryAfter,leaseUntil",
            ).get("Item", {})
            if item.get("sourceListingId") == "thebestcar:" + car["detailPageNum"]:
                evidence.append(kind + "-pending")
                if item.get("retryAfter"):
                    evidence.append(
                        kind
                        + (
                            "-retry-early"
                            if int(item["retryAfter"]) < CHECK.timestamp() * 1000
                            else "-retry-late"
                        )
                    )
        yield car, current["detail"], evidence


def history(car):
    logs = boto3.client("logs", region_name=tb.REGION)
    plate = car["carNumber"]
    listing = car["detailPageNum"]
    if not re.fullmatch("[0-9가-힣 -]{4,16}", plate) or not re.fullmatch(
        "[0-9]{5,18}", listing
    ):
        return []
    events = []
    for page in logs.get_paginator("filter_log_events").paginate(
        logGroupName="/aws/batch/bcar-prod",
        startTime=int(d.START.timestamp() * 1000),
        filterPattern=f'?"{plate}" ?"{listing}"',
    ):
        for event in page["events"]:
            msg = event["message"]
            if plate not in msg and listing not in msg:
                continue
            when = datetime.fromtimestamp(event["timestamp"] / 1000, tz=CHECK.tzinfo)
            category = "asset" if " collection." in msg else "other"
            events.append((when, category))
    return sorted(events)


if __name__ == "__main__":
    if boto3.client("sts").get_caller_identity()["Account"] != "313736530215":
        raise RuntimeError("Account")
    for car, detail, evidence in candidates():
        history_rows = history(car)
        print(
            "RECOVERY time",
            evidence,
            "photos",
            len(detail.get("images", [])),
            "report",
            bool(detail.get("carCheckSrc")),
            "prior",
            sum(ts < CHECK for ts, _ in history_rows),
            "later",
            sum(ts >= CHECK for ts, _ in history_rows),
            "first",
            [(ts.strftime("%m%d%H%M"), cat) for ts, cat in history_rows[:2]],
        )
