"""Only the 84 previously checked profiles. Never persist identifiers in workflow logs."""

import os, re, json
from pathlib import Path
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import boto3
import requests
import trade_backfill as tb
import trade_diagnose as d

CHECK = datetime.fromisoformat("2026-12-18T19:30:14+00:00")
TIMES = {
    (35, "jym"): "1444",
    (35, "gojunyong"): "1328",
    (36, "no1-kcar"): "1327",
    (38, "pocari"): "1518",
    (55, "jym"): "1521",
}


def limits():
    counts = Counter()
    for line in Path(__file__).with_suffix(".json").read_text().splitlines():
        n, *key = json.loads(line)
        counts[tuple(key)] += n
    if (
        sum(counts.values()) != 84
        or sum(n for k, n in counts.items() if k[-1] == "after") != 72
    ):
        raise RuntimeError("Unexpected original cohort")
    return counts


def log_index():
    logs = boto3.client("logs", region_name=tb.REGION)
    events = defaultdict(set)
    for page in logs.get_paginator("filter_log_events").paginate(
        logGroupName="/aws/batch/bcar-prod",
        startTime=int(d.START.timestamp() * 1000),
        endTime=int(CHECK.timestamp() * 1000),
        filterPattern='"올림"',
    ):
        for event in page["events"]:
            match = re.search(r"올림 \d+/\d+:\s*(\S+)", event["message"])
            if match:
                events[match[1]].add(event["timestamp"])
    if not events:
        raise RuntimeError("No history")
    return events


# Evidence is limited to the earlier upload log, original segment profiles,
# and the one queue entry compared at the diagnostic timestamp.
# Run 50450538376 confirmed the same listing, generation and photo-list hash at CHECK only for the 20-photo row.
MATCHED_PHOTOS = 20


def queue_candidate(car):
    if MATCHED_PHOTOS not in (18, 20):
        return False
    db = boto3.resource("dynamodb", region_name=tb.REGION)
    current = (
        db.Table(tb.CARS)
        .get_item(
            Key={"carNumber": car["carNumber"]},
            ConsistentRead=True,
            ProjectionExpression="isActive,detailPageNum,#d.images,#d.presentationNumber",
            ExpressionAttributeNames={"#d": "detail"},
        )
        .get("Item", {})
    )
    if (
        not current.get("isActive")
        or current.get("detailPageNum") != car["detailPageNum"]
        or current.get("detail", {}).get("presentationNumber")
        != car["detail"]["presentationNumber"]
    ):
        return False
    images = current["detail"].get("images") or []
    if len(images) != MATCHED_PHOTOS:
        return False
    import hashlib

    value = "".join(f"{len(url.encode('utf-16-le')) // 2}:{url}" for url in images)
    queued = (
        db.Table(tb.REFS)
        .get_item(
            Key={
                "listingId": "asset-photo-queue:thebestcar",
                "referenceId": car["carNumber"],
            },
            ConsistentRead=True,
            ProjectionExpression="sourceListingId,photoListHash",
        )
        .get("Item", {})
    )
    return (
        queued.get("sourceListingId") == "thebestcar:" + car["detailPageNum"]
        and queued.get("photoListHash") == hashlib.sha256(value.encode()).hexdigest()
    )


def cohort(rows, events):
    budget = limits()
    buckets = defaultdict(list)
    for part, site, car in rows:
        if (
            d.exclusion(car) != "eligible"
            or d.status(car) != "both_missing"
            or not car["detail"].get("presentationNumber")
            or car.get("paid")
        ):
            continue
        origin, assigned, uploaded = d.profile(part, site, car)[6:9]
        times = events.get(car["carNumber"], set())
        assigned_ts = car.get("assignedAt")
        if (
            assigned_ts
            and datetime.fromisoformat(assigned_ts.replace("Z", "+00:00")) >= CHECK
        ):
            continue
        if assigned == "after" and not assigned_ts.startswith("2026-12-18T17:11:"):
            continue
        if uploaded in ("during", "after"):
            ts = datetime.fromisoformat(car["uploadedAt"].replace("Z", "+00:00"))
            if ts >= CHECK:
                # A previously pending vehicle may have been uploaded since the check.
                # Do not select a different time window without historical evidence.
                continue
            if not any(abs(e - ts.timestamp() * 1000) < 60000 for e in times):
                continue
            if uploaded == "during" and TIMES.get((part, site)) != ts.strftime("%H%M"):
                continue
        elif times:
            continue
        if uploaded == "none" and car.get("uploadStatus") != (
            "PENDING" if assigned != "none" else "NONE"
        ):
            continue
        if uploaded == "before" and car.get("uploadStatus") != "NONE":
            continue
        key = part, site, origin, assigned, uploaded
        if key not in budget or (part, site) == (51, "no1-kcar"):
            continue
        if (part, site) == (46, "no1-kcar") and not queue_candidate(car):
            continue
        buckets[key].append(car)
    targets = []
    for key, n in budget.items():
        matched = buckets.get(key, [])
        if len(matched) > n:
            print("RECOVERY ambiguous", key[:2], n, len(matched))
            continue
        if len(matched) < n:
            print("RECOVERY absent", key[:2], n - len(matched))
        targets.extend((key[0], key[1], car) for car in matched)
    if len(targets) > 83 or len(targets) != len(
        {c["carNumber"] for _, _, c in targets}
    ):
        raise RuntimeError("Cohort mismatch")
    return targets


def snapshot():
    counts = Counter()
    rows = []
    with ThreadPoolExecutor(max_workers=4) as pool:
        for totals, missing in pool.map(
            d.scan, [(n, site) for n in range(tb.PARTS) for site in tb.SITES]
        ):
            counts.update(totals)
            rows.extend(missing)
    print("RECOVERY snapshot", dict(counts), flush=True)
    return rows


def valid(current, prior):
    return (
        current.get("isActive") is True
        and current.get("carNumber") == prior["carNumber"]
        and current.get("detailPageNum") == prior["detailPageNum"]
        and all(
            current.get("detail", {}).get(k) == prior["detail"].get(k)
            for k in ("presentationNumber", "sourceKey", "modelYear", *tb.FIELDS)
        )
        and all(k not in current["detail"] for k in tb.FIELDS)
    )


def run(targets):
    db = boto3.resource("dynamodb", region_name=tb.REGION)
    cars, refs = db.Table(tb.CARS), db.Table(tb.REFS)
    pace = tb.SharedPacing()
    counts = Counter()
    saved = []
    held = set()

    def read(prior):
        return cars.get_item(
            Key={"carNumber": prior["carNumber"]},
            ConsistentRead=True,
            ProjectionExpression="carNumber,detailPageNum,isActive,#d",
            ExpressionAttributeNames={"#d": "detail"},
        ).get("Item", {})

    with requests.Session() as http:
        for part, site, prior in targets:
            if tb.stopped(cars):
                raise RuntimeError("Control stopped")
            current = read(prior)
            if not valid(current, prior) or (
                (part, site) == (46, "no1-kcar")
                and len(current["detail"].get("images", [])) != MATCHED_PHOTOS
            ):
                counts["changed"] += 1
                continue
            if site in held or not pace.permit(refs, site):
                counts["held"] += 1
                continue
            result = tb.read_page(http, "https://" + tb.SITES[site], current)
            if isinstance(result, dict):
                outcome = tb.update(cars, current, result)
                if outcome.startswith("saved"):
                    saved.append((current, result))
            else:
                outcome = result
                if outcome in (
                    "http_401",
                    "http_403",
                    "http_429",
                    "SSLError",
                    "restricted",
                    "login",
                    "ConnectTimeout",
                    "ReadTimeout",
                ):
                    held.add(site)
            counts[outcome] += 1
            if not outcome.startswith("saved"):
                print("RECOVERY skipped", part, site, outcome)
    print("RECOVERY saved", len(saved), dict(counts))
    verified = sum(
        read(car).get("detail") == car["detail"] | delta for car, delta in saved
    )
    print("RECOVERY readback", verified, "of", len(saved))
    if verified != len(saved):
        raise RuntimeError("Readback mismatch")


def main():
    if boto3.client("sts").get_caller_identity()["Account"] != "313736530215":
        raise RuntimeError("Wrong account")
    mode = os.environ["MODE"]
    if mode == "recover":
        sha = os.environ["EXPECTED_SHA"]
        assert re.fullmatch("[0-9a-f]{40}", sha)
        image = boto3.client("ecr").describe_images(
            repositoryName="bcar-prod", imageIds=[{"imageTag": "latest"}]
        )["imageDetails"][0]
        if sha not in image.get("imageTags", []):
            raise RuntimeError("Production does not use the reviewed image")
        print("RECOVERY production sha verified", sha)
    events = log_index()
    targets = cohort(snapshot(), events)
    print(
        "RECOVERY matched",
        len(targets),
        "of 84",
        dict(Counter(d.window(car.get("uploadedAt")) for _, _, car in targets)),
    )
    if mode == "recover":
        run(targets)
        remaining = cohort(snapshot(), events)
        print("RECOVERY remaining", len(remaining))


if __name__ == "__main__":
    main()
