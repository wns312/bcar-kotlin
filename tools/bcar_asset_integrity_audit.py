# /// script
# requires-python = ">=3.11"
# dependencies = ["boto3", "pillow", "beautifulsoup4"]
# ///
"""Read-only production audit. Emit counts, never vehicle identifiers or archive keys."""

from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from io import BytesIO
import json
import os
import re
from urllib.parse import urljoin, urlsplit
from zipfile import ZipFile, BadZipFile

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from boto3.dynamodb.conditions import Key
from bs4 import BeautifulSoup
from PIL import Image
from bcar_detail_schedule_audit import read_lines

REGION = "ap-northeast-2"
CAR_TABLE = "bcar-prod-cars"
REFERENCES = "bcar-prod-asset-references"
HASH = re.compile(r"[a-f0-9]{64}\Z")
PHOTO, REPORT, SNAPSHOT = "VEHICLE_IMAGE", "PERFORMANCE_REPORT", "PERFORMANCE_REPORT_SNAPSHOT"
TYPES = {PHOTO: {"image/jpeg", "image/png"}, REPORT: {"text/html", "application/xhtml+xml", "application/pdf", "image/jpeg", "image/png"},
         SNAPSHOT: {"application/zip"}}
PREFIX = {PHOTO: "assets/sha256/", REPORT: "inspection/sha256/", SNAPSHOT: "inspection/sha256/"}
TELEMETRY = re.compile(r"ASSET_COLLECTION source=([a-z0-9:-]+) kind=(photos|inspection_report) stage=incremental outcome=([a-z_]+)")
VEHICLE_EVENT = re.compile(r"Vehicle (\S+) (photo|inspection report) collection\.")
SITE_COUNTS = {"carmodoo:insaeng": 2, "carmodoo:eutteum": 2, "carmodoo:hangisa": 1}


def emit(label, result):
    print(label + " " + json.dumps(result, sort_keys=True), flush=True)


def source_photo(url):
    if not isinstance(url, str) or not url.strip():
        return False
    try:
        parsed = urlsplit(urljoin("https://thebestcar.kr/car/carView.html", url))
        return (parsed.hostname == "image.carmodoo.com" and parsed.username is None
                and ((parsed.scheme == "https" and parsed.port in (None, 443))
                     or (parsed.scheme == "http" and parsed.port in (None, 80))))
    except ValueError:
        return False


def source_report(url):
    if not isinstance(url, str) or not url.strip():
        return False
    try:
        parsed = urlsplit(url)
        return (parsed.scheme == "https" and parsed.hostname == "ck.carmodoo.com" and parsed.port in (None, 443)
                and parsed.username is None and parsed.path == "/carCheck/carmodooPrint.do" and bool(parsed.query.strip()))
    except ValueError:
        return False


def pages(table, **args):
    while True:
        page = table.scan(**args)
        yield from page["Items"]
        if not page.get("LastEvaluatedKey"):
            return
        args["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def queue_cohort(batch, logs, since):
    found = defaultdict(dict)
    report_queue_results = Counter()
    low, high = (int(t.timestamp() * 1000) for t in (since + timedelta(minutes=9), since + timedelta(hours=4)))
    for name in ("asset-incremental", "asset-report-incremental"):
        ids = [item["jobId"] for page in batch.get_paginator("list_jobs").paginate(
            jobQueue="bcar-prod-queue", filters=[{"name": "JOB_NAME", "values": [name]}],
        ) for item in page["jobSummaryList"] if low <= item["createdAt"] < high]
        for offset in range(0, len(ids), 100):
            for job in batch.describe_jobs(jobs=ids[offset:offset + 100])["jobs"]:
                signal = None
                for timestamp, line in read_lines(logs, job):
                    if match := TELEMETRY.search(line):
                        signal = match.groups()
                        continue
                    if event := VEHICLE_EVENT.search(line):
                        kind = "photos" if event[2] == "photo" else "inspection_report"
                        if signal and signal[0] in SITE_COUNTS and signal[1] == kind:
                            key = event[1], signal[0]
                            previous = found[key].get(kind, (0, None))
                            if timestamp >= previous[0]:
                                found[key][kind] = (timestamp, signal[2])
                            if kind == "inspection_report":
                                if match := re.search(r"snapshot incomplete \((source HTTP \d{3}|[A-Za-z]+Exception)\)", line):
                                    report_queue_results[match[1]] += 1
                                elif "snapshot bytes" in line:
                                    report_queue_results["packaged_snapshot"] += 1
                        signal = None
    actual_counts = Counter(site for _, site in found)
    emit("ASSET_0200_COHORT", {
        "distinct_site_counts": dict(actual_counts), "matches_detail_queue_counters": actual_counts == SITE_COUNTS,
        "candidate_vehicles": len(found), "photo_jobs_processed": sum(x.get("photos", (0, None))[1] == "processed" for x in found.values()),
        "report_jobs_processed": sum(x.get("inspection_report", (0, None))[1] == "processed" for x in found.values()),
        "both_processed": sum(all(x.get(k, (0, None))[1] == "processed" for k in ("photos", "inspection_report")) for x in found.values()),
        "report_queue_results": dict(report_queue_results),
    })
    return found


def valid(row, kind):
    digest = row.get("sha256", "")
    return (HASH.fullmatch(digest) and row.get("objectKey") == f"{PREFIX[kind]}{digest[:2]}/{digest}"
            and row.get("contentType") in TYPES[kind] and 0 < row.get("sizeBytes", 0) <= 32 * 1024 * 1024)


def fingerprint(urls):
    return sha256("".join(f"{len(u.encode('utf-16-le')) // 2}:{u}" for u in urls).encode()).hexdigest()


def inventory(s3, bucket, prefix):
    try:
        rows = {row["Key"]: row["Size"] for page in s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=prefix)
                for row in page.get("Contents", [])}
        return rows, None
    except (ClientError, BotoCoreError) as err:
        return None, err.response["Error"]["Code"] if isinstance(err, ClientError) else type(err).__name__


def object_state(item, remote):
    if remote is None:
        return "unverified"
    size = remote.get(item["objectKey"])
    return "present" if size == item["sizeBytes"] else ("missing" if size is None else "size_mismatch")


def read_verified(s3, bucket, item):
    response = s3.get_object(Bucket=bucket, Key=item["objectKey"])
    with response["Body"] as body:
        data = body.read(int(item["sizeBytes"]) + 1)
    if (len(data) != item["sizeBytes"] or sha256(data).hexdigest() != item["sha256"]
            or response["ContentType"] != item["contentType"] or response.get("Metadata", {}).get("sha256") != item["sha256"]):
        raise ValueError("Archive checksum mismatch")
    return data


def image_check(body):
    with Image.open(BytesIO(body)) as image:
        if image.format not in ("JPEG", "PNG"):
            raise ValueError("Unexpected photo format")
        image.load()


def deep_check(s3, bucket, plate, photos, originals, snapshots):
    counts = Counter()
    for row in photos:
        try:
            image_check(read_verified(s3, bucket, row))
            counts["photos_verified"] += 1
        except (ValueError, ClientError, BotoCoreError, OSError):
            counts["photo_failed"] += 1
    if originals:
        original = originals[0]
        try:
            data = read_verified(s3, bucket, original)
            media = original["contentType"]
            if media in ("text/html", "application/xhtml+xml"):
                dom = BeautifulSoup(data, "html.parser", from_encoding="utf-8")
                field = next((el for el in dom.select("th") if re.fullmatch(r"[①-⑳]?자동차등록번호", re.sub(r"\s+", "", el.get_text()))), None)
                value = field.find_next_sibling() if field else None
                if not value or re.sub(r"\s+", "", value.get_text()) != re.sub(r"\s+", "", plate):
                    raise ValueError("Report vehicle mismatch")
            elif media == "application/pdf":
                if not data.startswith(b"%PDF-"):
                    raise ValueError("Invalid PDF")
            else:
                image_check(data)
            counts["original_verified"] += 1
        except (ValueError, ClientError, BotoCoreError, OSError):
            counts["original_failed"] += 1
        for row in snapshots:
            try:
                with ZipFile(BytesIO(read_verified(s3, bucket, row))) as archive:
                    original_info, view = archive.getinfo("original.html"), archive.getinfo("view.html")
                    if 0 < original_info.file_size <= 32 * 1024 * 1024 and view.file_size > 0 and sha256(archive.read(original_info)).hexdigest() == original["sha256"]:
                        counts["snapshot_verified"] += 1
                        break
            except (ValueError, KeyError, ClientError, BotoCoreError, OSError, BadZipFile):
                continue
        if snapshots and not counts["snapshot_verified"]:
            counts["snapshot_failed"] += 1
    return counts


def main():
    session = boto3.Session(region_name=REGION)
    assert session.client("sts").get_caller_identity()["Account"] == "313736530215"
    timestamp, _, mode = os.environ["BCAR_R2_AUDIT_SINCE"].partition("|")
    since = datetime.fromisoformat(timestamp)
    cohort = queue_cohort(session.client("batch"), session.client("logs"), since)
    dynamo = session.resource("dynamodb", config=Config(retries={"mode": "adaptive", "max_attempts": 8}))
    config = json.loads(session.client("secretsmanager").get_secret_value(SecretId="bcar-prod-asset-r2")["SecretString"])
    prefix = "bcar.asset.r2."
    endpoint = config[prefix + "endpoint"]
    assert urlsplit(endpoint).scheme == "https" and urlsplit(endpoint).hostname.endswith(".r2.cloudflarestorage.com")
    bucket = config[prefix + "bucket"]
    storage = session.client("s3", endpoint_url=endpoint, region_name="auto",
                             aws_access_key_id=config[prefix + "access-key-id"], aws_secret_access_key=config[prefix + "secret-access-key"],
                             config=Config(max_pool_connections=20, connect_timeout=8, read_timeout=15, s3={"addressing_style": "path"}))
    if mode == "cohort":
        audit_cohort(dynamo, storage, bucket, cohort)
        return
    if mode == "formats":
        audit_cohort(dynamo, storage, bucket, cohort, verify_bytes=False)
        return
    with ThreadPoolExecutor(max_workers=4) as pool:
        photos_index = pool.submit(inventory, storage, bucket, PREFIX[PHOTO])
        reports_index = pool.submit(inventory, storage, bucket, PREFIX[REPORT])
        audit(dynamo, storage, bucket, cohort, photos_index, reports_index)


def audit_cohort(dynamo, storage, bucket, cohort, *, verify_bytes=True):
    cars, references = dynamo.Table(CAR_TABLE), dynamo.Table(REFERENCES)
    expected = Counter()
    selected = []
    for plate, site in cohort:
        row = cars.get_item(Key={"carNumber": plate}, ConsistentRead=True).get("Item", {})
        detail = row.get("detail") or {}
        if row.get("isActive") is not True or detail.get("sourceKey") != site:
            continue
        listing = "thebestcar:" + row["detailPageNum"]
        pointer = references.get_item(Key={"listingId": "asset-current:" + listing,
                                          "referenceId": sha256(plate.encode()).hexdigest()}, ConsistentRead=True).get("Item", {})
        if pointer.get("photoListHash") != fingerprint(detail.get("images", [])):
            pointer = {}
        args = {"KeyConditionExpression": Key("listingId").eq(listing), "ConsistentRead": True}
        refs = []
        while True:
            result = references.query(**args)
            refs.extend(ref for ref in result["Items"] if ref.get("carNumber") == plate)
            if not result.get("LastEvaluatedKey"):
                break
            args["ExclusiveStartKey"] = result["LastEvaluatedKey"]
        urls = detail.get("images", [])
        orders = {order for order, url in enumerate(urls) if source_photo(url)}
        photos = [ref for ref in refs if ref.get("type") == PHOTO and valid(ref, PHOTO)
                  and int(ref["order"]) in orders and ref["sourceUrl"] == urls[int(ref["order"])]
                  and pointer.get("versionsByOrder", {}).get(str(ref["order"])) == ref["sha256"]]
        report_url = detail.get("carCheckSrc")
        originals = sorted((ref for ref in refs if ref.get("type") == REPORT and valid(ref, REPORT) and ref["sourceUrl"] == report_url),
                           key=lambda ref: ref.get("collectedAt", ""), reverse=True)
        snapshots = [ref for ref in refs if ref.get("type") == SNAPSHOT and valid(ref, SNAPSHOT) and ref["sourceUrl"] == report_url]
        expected.update({"currently_matching_vehicles": 1, "photo_expected_slots": len(orders), "photo_matched_slots": len(photos),
                         "report_expected_vehicles": int(source_report(report_url)), "report_ref_vehicles": int(bool(originals)),
                         "snapshot_ref_vehicles": int(bool(snapshots))})
        if originals:
            expected["original_" + originals[0]["contentType"]] += 1
            if not snapshots:
                expected["without_snapshot_" + originals[0]["contentType"]] += 1
        selected.append((plate, photos, originals, snapshots))
    if verify_bytes:
        with ThreadPoolExecutor(max_workers=5) as pool:
            for result in pool.map(lambda args: deep_check(storage, bucket, *args), selected):
                expected.update(result)
    emit("ASSET_0200_VERIFIED_FILES", dict(expected))


def audit(dynamo, storage, bucket, cohort, photos_index, reports_index):
    active = {(f'thebestcar:{row["detailPageNum"]}', row["carNumber"]): row.get("detail", {}) for row in pages(
        dynamo.Table(CAR_TABLE), FilterExpression="isActive = :on AND attribute_exists(detailPageNum)",
        ExpressionAttributeValues={":on": True}, ProjectionExpression="carNumber,detailPageNum,#d",
        ExpressionAttributeNames={"#d": "detail"}, ConsistentRead=True,
    )}
    current, history, records, historical, queues, checkpoint = {}, defaultdict(list), defaultdict(list), Counter(), Counter(), Counter()
    photo_keys, report_keys = set(), set()
    for row in pages(dynamo.Table(REFERENCES),
                     ProjectionExpression="listingId,referenceId,carNumber,photoListHash,versionsByOrder,scanComplete,sourceUrl,#kind,#order,sha256,objectKey,contentType,sizeBytes,collectedAt",
                     ExpressionAttributeNames={"#kind": "type", "#order": "order"}, ConsistentRead=True):
        listing, plate, kind = row["listingId"], row.get("carNumber"), row.get("type")
        if kind in TYPES:
            historical[kind] += 1
            if valid(row, kind):
                (photo_keys if kind == PHOTO else report_keys).add(row["objectKey"])
            key = listing, plate
            if key in active and valid(row, kind):
                (history if kind == PHOTO else records)[key].append(row)
        elif listing.startswith("asset-current:"):
            key = listing.removeprefix("asset-current:"), plate
            if key in active:
                current[key] = row
        elif listing.startswith(("asset-photo-queue:", "asset-report-queue:", "asset-vehicle-queue:")):
            queues[listing] += 1
        elif row.get("scanComplete") is True:
            for run, partition in (("prod-active-20261205", "asset-backfill:shard:prod-active-20261205:"),
                                   ("inspection-prod-20261207", "asset-backfill:inspection:shard:inspection-prod-20261207:")):
                if listing.startswith(partition):
                    checkpoint[run] += 1
    photo_index, pe = photos_index.result()
    report_index, re_ = reports_index.result()
    emit("ASSET_ARCHIVE_TOTAL", {
        "all_reference_rows": dict(historical), "r2_photo_objects": len(photo_index) if photo_index is not None else None,
        "r2_report_objects": len(report_index) if report_index is not None else None,
        "referenced_photos_missing_in_r2": len(photo_keys - photo_index.keys()) if photo_index is not None else None,
        "referenced_reports_missing_in_r2": len(report_keys - report_index.keys()) if report_index is not None else None,
        "r2_list_errors": [pe, re_], "active_queue_counts": {"photo": queues["asset-photo-queue:thebestcar"], "report": queues["asset-report-queue:thebestcar"]},
        "canonical_backfill_queue_counts": {"photo": queues["asset-vehicle-queue:photos:prod-active-queue-20261208"],
                                           "report": queues["asset-vehicle-queue:inspection_report:prod-active-queue-20261208"]},
        "legacy_checkpoint_rows": dict(checkpoint),
    })
    summary = Counter(active=len(active))
    targeted = Counter()
    random_samples = []
    for key, detail in active.items():
        listing, plate = key
        urls = detail.get("images", [])
        report = detail.get("carCheckSrc")
        summary["active_with_detail"] += bool(detail)
        summary["photo_source_urls"] += sum(bool(url.strip()) for url in urls)
        orders = {i for i, url in enumerate(urls) if source_photo(url)}
        summary["photo_eligible_slots"] += len(orders)
        summary["photo_eligible_vehicles"] += bool(orders)
        pointer = current.get(key)
        pointer_matches = pointer is not None and pointer.get("photoListHash") == fingerprint(urls)
        candidates = defaultdict(dict)
        if pointer is None or pointer_matches:
            for row in history[key]:
                idx = int(row.get("order", -1))
                if idx in orders and row.get("sourceUrl") == urls[idx] and (not pointer or pointer["versionsByOrder"].get(str(idx)) == row["sha256"]):
                    candidates[idx][row["sha256"]] = row
        photo_rows = [next(iter(items.values())) for items in candidates.values() if len(items) == 1]
        summary["photo_matched_slots"] += len(photo_rows)
        if orders:
            summary["photo_stale_pointer"] += pointer is not None and not pointer_matches
            summary["photo_all_refs" if len(photo_rows) == len(orders) else ("photo_some_refs" if photo_rows else "photo_zero_refs")] += 1
        photo_states = Counter(object_state(row, photo_index) for row in photo_rows)
        summary.update({f"photo_r2_{label}_slots": n for label, n in photo_states.items()})
        if orders and photo_index is not None:
            summary["photo_all_r2" if photo_states["present"] == len(orders) else ("photo_some_r2" if photo_states["present"] else "photo_zero_r2")] += 1
        eligible_report = source_report(report)
        summary["report_nonempty_url"] += bool(report and report.strip())
        summary["report_eligible_vehicles"] += eligible_report
        matched = [row for row in records[key] if eligible_report and row["sourceUrl"] == report]
        matched.sort(key=lambda row: row.get("collectedAt", ""), reverse=True)
        originals = [row for row in matched if row["type"] == REPORT]
        snapshots = [row for row in matched if row["type"] == SNAPSHOT]
        summary["report_original_ref_vehicles"] += bool(originals)
        summary["report_snapshot_ref_vehicles"] += bool(snapshots and originals)
        if report_index is not None:
            has_original = any(object_state(row, report_index) == "present" for row in originals)
            has_snapshot = any(object_state(row, report_index) == "present" for row in snapshots)
            summary["report_original_r2_vehicles"] += has_original
            summary["report_snapshot_r2_vehicles"] += has_original and has_snapshot
            summary["report_html_original_without_snapshot"] += has_original and not has_snapshot and originals[0]["contentType"] in ("text/html", "application/xhtml+xml")
        if (plate, detail.get("sourceKey")) in cohort:
            targeted["currently_matching_vehicles"] += 1
            targeted["photo_expected_slots"] += len(orders)
            targeted["photo_matched_slots"] += len(photo_rows)
            targeted["photo_full_reference_vehicles"] += bool(orders and len(photo_rows) == len(orders))
            targeted["report_expected_vehicles"] += eligible_report
            targeted["report_ref_vehicles"] += bool(originals)
            targeted["snapshot_ref_vehicles"] += bool(snapshots)
            targeted.update(deep_check(storage, bucket, plate, photo_rows, originals, snapshots))
        elif photo_rows and originals:
            random_samples.append((sha256(listing.encode()).digest(), plate, photo_rows[:1], originals, snapshots))
    emit("ASSET_ACTIVE_COVERAGE", dict(summary))
    emit("ASSET_0200_VERIFIED_FILES", dict(targeted))
    tested = Counter()
    for _, plate, photos, originals, snapshots in sorted(random_samples)[:12]:
        tested.update(deep_check(storage, bucket, plate, photos, originals, snapshots))
    emit("ASSET_ARCHIVE_CHECKSUM_SAMPLE", dict(tested))


if __name__ == "__main__":
    main()
