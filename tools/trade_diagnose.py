"""Read-only snapshot of missing trade fields by stable backfill segment. No identifiers."""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import os
import re
import threading
import boto3
from botocore.exceptions import ClientError
import trade_backfill as tb

local = threading.local()
CUTOFF = datetime.fromisoformat("2026-12-18T16:05:37+00:00")
START = datetime.fromisoformat("2026-12-18T13:07:30+00:00")
KNOWN = {
    (5, "gojunyong"): "different_presentation",
    (46, "no1-kcar"): "different_presentation",
    (56, "hangisa"): "different_presentation",
    (41, "hangisa"): "no_detail_small",
    (42, "gojunyong"): "no_detail_small",
}


def window(value):
    if not value:
        return "none"
    try:
        ts = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if ts >= CUTOFF:
            return "after"
        if ts >= START:
            return "during"
        return "before"
    except (ValueError, TypeError, AttributeError):
        return "unknown"


def status(car):
    detail = car.get("detail") or {}
    if not any(
        k in detail for k in ("sourceKey", "modelYear", "tradeType", "sellingDealer")
    ):
        return "no_detail"
    if not str(car.get("detailPageNum", "")).isdigit():
        return "invalid_id"
    if detail.get("tradeType") in ("매매알선", "직접매도") and detail.get(
        "sellingDealer"
    ):
        return "complete"
    if detail.get("tradeType") or detail.get("sellingDealer"):
        return "partial"
    return "both_missing"


def exclusion(car):
    detail = car.get("detail") or {}
    if "modelYear" not in detail:
        return "no_model_year"
    if all(k in detail for k in tb.FIELDS):
        return "keys_present"
    if not re.fullmatch("[0-9]{1,18}", car.get("detailPageNum", "")):
        return "bad_id"
    if car["carNumber"].startswith("_"):
        return "control"
    return "eligible"


def scan(key):
    part, site = key
    if not hasattr(local, "cars"):
        local.cars = (
            boto3.Session(region_name=tb.REGION).resource("dynamodb").Table(tb.CARS)
        )
    params = dict(
        **tb.segment(site, part),
        ConsistentRead=True,
        FilterExpression="isActive=:yes",
        ExpressionAttributeValues={":yes": True},
        ExpressionAttributeNames={"#d": "detail"},
        ProjectionExpression="carNumber,detailPageNum,assignedAt,uploadedAt,paid,uploadStatus,#d.modelYear,#d.presentationNumber,#d.tradeType,#d.sellingDealer,#d.sourceKey",
    )
    rows = []
    totals = Counter()
    while True:
        page = local.cars.scan(**params)
        for car in page["Items"]:
            code = status(car)
            totals[code] += 1
            if code != "complete":
                rows.append((part, site, car))
        if not page.get("LastEvaluatedKey"):
            return totals, rows
        params["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def profile(part, site, car):
    d = car.get("detail") or {}
    origin = d.get("sourceKey")
    return (
        part,
        site,
        KNOWN.get((part, site), "-"),
        status(car),
        exclusion(car),
        "present" if d.get("presentationNumber") else "blank",
        "mirror" if origin and origin.startswith("carmodoo:") else "legacy",
        window(car.get("assignedAt")),
        window(car.get("uploadedAt")),
        bool(car.get("paid")),
        "assigned" if car.get("assignedAt") else "unassigned",
    )


def history(rows):
    """Corroborate candidate windows with asset observations. No further HTTP checks."""
    import hashlib
    from datetime import timezone

    def minute(date):
        if date < START:
            return "prior"
        return date.strftime("%H%M")

    refs = boto3.resource("dynamodb", region_name=tb.REGION).Table(tb.REFS)
    if len(rows) > 100:
        return
    for part, site, car in rows:
        if window(car.get("uploadedAt")) == "after":
            continue
        source = car.get("detail", {}).get("sourceKey", "legacy")
        if source not in {"carmodoo:" + s for s in tb.SITES}:
            source = "legacy"
        listing = "thebestcar:" + car["detailPageNum"]
        current = (
            refs.get_item(
                Key={
                    "listingId": "asset-current:" + listing,
                    "referenceId": hashlib.sha256(
                        car["carNumber"].encode()
                    ).hexdigest(),
                },
                ProjectionExpression="observedAtMs",
                ConsistentRead=True,
            )
            .get("Item", {})
            .get("observedAtMs")
        )
        observed = (
            minute(datetime.fromtimestamp(float(current) / 1000, tz=timezone.utc))
            if current
            else "-"
        )
        args = dict(
            KeyConditionExpression="listingId=:id",
            ExpressionAttributeValues={":id": listing},
            ProjectionExpression="collectedAt,carNumber",
            ConsistentRead=True,
        )
        dates = []
        while True:
            page = refs.query(**args)
            dates.extend(
                datetime.fromisoformat(item["collectedAt"].replace("Z", "+00:00"))
                for item in page["Items"]
                if item.get("collectedAt") and item.get("carNumber") == car["carNumber"]
            )
            if not page.get("LastEvaluatedKey"):
                break
            args["ExclusiveStartKey"] = page["LastEvaluatedKey"]
        print(
            "CHECK history",
            part,
            site,
            source,
            window(car.get("uploadedAt")),
            "current / oldest / newest",
            observed,
            minute(min(dates)) if dates else "-",
            minute(max(dates)) if dates else "-",
        )
    logs = boto3.client("logs", region_name=tb.REGION)
    batches = Counter()
    for page in logs.get_paginator("filter_log_events").paginate(
        logGroupName="/aws/batch/bcar-prod",
        startTime=int(START.timestamp() * 1000),
        endTime=int(datetime.now(timezone.utc).timestamp() * 1000),
        filterPattern='?"stage=detail" ?"assigned=" ?"Draft writes completed" ?"Collecting detail cars"',
    ):
        for event in page["events"]:
            msg = event["message"]
            when = minute(
                datetime.fromtimestamp(event["timestamp"] / 1000, tz=timezone.utc)
            )
            source = re.search(
                r"ASSET_COLLECTION source=(\S+) kind=photos stage=detail", msg
            )
            if source and source[1] in {"carmodoo:" + s for s in tb.SITES}:
                batches[(when, source[1])] += 1
            if "Draft writes completed" in msg:
                print("CHECK batch draft complete", when)
            assignment = re.search(r"assigned=(\d+) released=(\d+)", msg)
            if assignment:
                print("CHECK batch assigned/released", when, *assignment.groups())
    print("CHECK history detail batches", sorted(batches.items())[:7])
    print("CHECK history detail batches", sorted(batches.items())[7:14])
    print("CHECK history detail batches", sorted(batches.items())[14:21])


def main():
    if (
        boto3.client("sts", region_name=tb.REGION).get_caller_identity()["Account"]
        != "313736530215"
    ):
        raise RuntimeError("Wrong AWS account")
    client = boto3.client("dynamodb", region_name=tb.REGION)
    try:
        print(
            "CHECK stream",
            client.describe_table(TableName=tb.CARS)["Table"].get(
                "StreamSpecification", {}
            ),
        )
    except ClientError as e:
        print("CHECK stream", e.response["Error"]["Code"])
    counts = Counter()
    rows = []
    with ThreadPoolExecutor(max_workers=4) as pool:
        for totals, missing in pool.map(
            scan, [(n, site) for n in range(tb.PARTS) for site in tb.SITES]
        ):
            counts.update(totals)
            rows.extend(missing)
    print("CHECK totals", sum(counts.values()), dict(counts))
    print("CHECK exclusions", dict(Counter(exclusion(row[2]) for row in rows)))
    if os.environ.get("VERIFY_SOURCE") == "true":
        from trade_check_source import probe

        probe(
            [
                r
                for r in rows
                if exclusion(r[2]) == "eligible" and status(r[2]) == "both_missing"
            ],
            START,
            CUTOFF,
        )
        return
    history(rows)
    print(
        "CHECK profile part/site/history/status/filter/presentation/origin/assignedAt/uploadedAt/paid/assignment"
    )
    for key, n in Counter(profile(*row) for row in rows).most_common(100):
        print("CHECK group", n, *key)


if __name__ == "__main__":
    main()
