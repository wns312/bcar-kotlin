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
    print(
        "CHECK profile part/site/history/status/filter/presentation/origin/assignedAt/uploadedAt/paid/assignment"
    )
    for key, n in Counter(profile(*row) for row in rows).most_common(100):
        print("CHECK group", n, *key)


if __name__ == "__main__":
    main()
