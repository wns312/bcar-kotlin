"""Build the private GEO inventory from current vehicles and their archive references."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone
from decimal import Decimal
import hashlib
import hmac
from itertools import islice
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from threading import local

from geo_attach_inspection_archives import attach_archives, connect_storage, connect_tables, object_reader
from geo_photo_review import review_gallery
from geo_preview_release import id_key, publish

ORIGIN = "https://inventory.bcar-geo-inventory-review.pages.dev/"
PHOTO_TYPES = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"}
HASH = re.compile(r"[0-9a-f]{64}")
SOURCE_ID = re.compile(r"[0-9]+")
VEHICLE_FIELDS = "carNumber,detailPageNum,isActive,company,title,price,#d"


def read_pages(method, **request):
    while True:
        page = method(**request)
        yield from page.get("Items", [])
        key = page.get("LastEvaluatedKey")
        if not key:
            return
        request["ExclusiveStartKey"] = key


def active_vehicles(cars, source_ids):
    names = {"#d": "detail"}
    values = {":on": True}
    condition = "isActive = :on AND attribute_exists(#d)"
    if source_ids:
        keys = [f":listing{i}" for i in range(len(source_ids))]
        values.update(zip(keys, source_ids))
        condition += f" AND detailPageNum IN ({', '.join(keys)})"
    return read_pages(
        cars.scan,
        ProjectionExpression=VEHICLE_FIELDS,
        FilterExpression=condition,
        ExpressionAttributeNames=names,
        ExpressionAttributeValues=values,
        ConsistentRead=True,
    )


def latest_vehicle(cars, source):
    item = cars.get_item(
        Key={"carNumber": source["carNumber"]}, ConsistentRead=True,
        ProjectionExpression=VEHICLE_FIELDS, ExpressionAttributeNames={"#d": "detail"},
    ).get("Item", {})
    if item.get("isActive") is True and item.get("detailPageNum") == source["detailPageNum"]:
        return item
    return None


def photo_list_hash(urls):
    value = "".join(f"{len(url.encode('utf-16-le')) // 2}:{url}" for url in urls)
    return hashlib.sha256(value.encode()).hexdigest()


def attached_photos(vehicle, references):
    plate = vehicle["carNumber"]
    source_id = "thebestcar:" + vehicle["detailPageNum"]
    urls = vehicle["detail"].get("images") or []
    if not urls or not all(isinstance(url, str) for url in urls):
        return []
    pointer = references.get_item(
        Key={"listingId": "asset-current:" + source_id, "referenceId": hashlib.sha256(plate.encode()).hexdigest()},
        ConsistentRead=True,
    ).get("Item")
    if pointer is not None and (
        pointer.get("carNumber") != plate or pointer.get("photoListHash") != photo_list_hash(urls)
    ):
        return []
    versions = pointer.get("versionsByOrder", {}) if pointer is not None else None
    candidates = {}
    rows = read_pages(
        references.query,
        KeyConditionExpression="listingId = :listing",
        FilterExpression="carNumber = :plate AND #kind = :photo",
        ExpressionAttributeNames={"#kind": "type", "#order": "order"},
        ExpressionAttributeValues={":listing": source_id, ":plate": plate, ":photo": "VEHICLE_IMAGE"},
        ProjectionExpression="#order, sourceUrl, sha256, objectKey, contentType, collectedAt",
        ConsistentRead=True,
    )
    for row in rows:
        order = exact_integer(row.get("order"))
        digest = row.get("sha256", "")
        if (
            order is None or not 0 <= order < len(urls) or not urls[order].strip()
            or row.get("sourceUrl") != urls[order] or not HASH.fullmatch(digest)
            or row.get("objectKey") != f"assets/sha256/{digest[:2]}/{digest}"
            or row.get("contentType") not in PHOTO_TYPES
            or (versions is not None and versions.get(str(order)) != digest)
        ):
            continue
        candidates.setdefault(order, {})[digest] = row

    return [
        (order, next(iter(matches.values()))) for order, matches in sorted(candidates.items())
        if len(matches) == 1
    ]


def exact_integer(value):
    if isinstance(value, (int, Decimal)) and not isinstance(value, bool) and int(value) == value:
        return int(value)
    return None


def listing_for(vehicle, photos, salt):
    detail = vehicle.get("detail", {})
    title = (vehicle.get("title") or "").strip()
    brand = "제네시스" if title.startswith("제네시스 ") else (vehicle.get("company") or "").strip()
    model = title.removeprefix(brand + " ") if brand else ""
    price = exact_integer(vehicle.get("price"))
    distance = exact_integer(detail.get("mileage"))
    registered = detail.get("modelYear") or ""
    fuel = detail.get("fuelType")
    body = detail.get("category")
    if not (brand and model and fuel and body and photos and price and price > 0 and distance is not None and distance >= 0):
        return None
    if not isinstance(registered, str) or not re.fullmatch(r"[0-9]{4}-(0[1-9]|1[0-2])", registered):
        return None
    try:
        date.fromisoformat(registered + "-01")
        observed = max(
            datetime.fromisoformat(row["collectedAt"].replace("Z", "+00:00")).astimezone(timezone.utc)
            for _, row in photos
        ).isoformat().replace("+00:00", "Z")
    except (KeyError, ValueError):
        return None
    token = f'{vehicle["carNumber"]}\0{vehicle["detailPageNum"]}'.encode()
    public_id = "v" + hmac.new(salt, token, hashlib.sha256).hexdigest()[:21]
    return {
        "publicId": public_id, "active": True, "approvedForPublicDisplay": True,
        "manufacturer": brand, "model": model, "priceManwon": price, "mileageKm": distance,
        "firstRegistration": registered, "fuel": fuel, "body": body, "verifiedAt": observed,
        "transmission": detail.get("gearBox") or "", "color": detail.get("color") or "",
        "hasAccident": detail.get("hasAccident"), "sourceVehicleNumber": vehicle["carNumber"],
        "sourceListingId": "thebestcar:" + vehicle["detailPageNum"],
        "photos": [
            {
                "file": row["sha256"] + "." + PHOTO_TYPES[row["contentType"]],
                "alt": f"{title} 사진 {order + 1}", "approvedForPublicDisplay": True,
            }
            for order, row in photos
        ],
    }


def eligible_rows(cars, source_ids):
    seen = set()
    for row in active_vehicles(cars, source_ids):
        source_id = row.get("detailPageNum") or ""
        number = row.get("carNumber") or ""
        if not (SOURCE_ID.fullmatch(source_id) and number and not number.startswith("_")):
            continue
        if (number, source_id) in seen:
            continue
        seen.add((number, source_id))
        yield row


def prepare_catalog(
    cars, references, read_object, assets, salt, source_ids=(), limit=None, tables_for_worker=None,
    include_reports=True,
):
    workers = local()

    def project(row):
        if tables_for_worker and not hasattr(workers, "tables"):
            workers.tables = tables_for_worker()
        current_cars, current_references = workers.tables if tables_for_worker else (cars, references)
        if row.get("isActive") is not True or not row.get("detail"):
            return None
        photos = attached_photos(row, current_references)
        if not photos:
            return None
        # The photo list and listing must still match the observations used to render the page.
        latest = latest_vehicle(current_cars, row)
        if not latest or latest.get("detail", {}).get("images") != row["detail"].get("images"):
            return None
        entry = listing_for(latest, photos, salt)
        if entry is None:
            return None
        attached = (
            attach_archives({"listings": [entry]}, current_cars, current_references, read_object, assets)
            if include_reports else 0
        )
        return entry, attached

    listings = []
    reports = 0
    candidates = 0
    iterator = eligible_rows(cars, source_ids)
    with ThreadPoolExecutor(max_workers=24 if tables_for_worker else 1) as pool:
        while chunk := list(islice(iterator, 96)):
            for projected in pool.map(project, chunk):
                if projected is None:
                    continue
                if limit is not None and len(listings) >= limit:
                    break
                entry, attached = projected
                listings.append(entry)
                reports += attached
            candidates += len(chunk)
            if tables_for_worker and candidates % 1920 == 0:
                print(f"Matched {len(listings)} listings after checking {candidates} active candidates.", flush=True)
            if limit is not None and len(listings) >= limit:
                break
    catalog = {"site": {"baseUrl": ORIGIN, "analyticsEnabled": True, "consultationInbox": True}, "listings": listings}
    return catalog, reports


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--region", default="ap-northeast-2")
    args.add_argument("--cars-table", default="bcar-prod-cars")
    args.add_argument("--reference-table", default="bcar-prod-asset-references")
    args.add_argument("--r2-secret", default="bcar-prod-asset-r2")
    args.add_argument("--source-listing", action="append", default=[])
    args.add_argument("--limit", type=int)
    args.add_argument("--publish", action="store_true")
    args.add_argument("--output", type=Path)
    args.add_argument("--ocr-limit", type=int, default=0, help="maximum new photo hashes to inspect")
    args.add_argument("--ocr-only", action="store_true", help="report OCR counts without writing a release or cache")
    options = args.parse_args()
    if options.limit is not None and options.limit < 1:
        args.error("--limit must be positive")
    if len(options.source_listing) > 100 or not all(SOURCE_ID.fullmatch(value) for value in options.source_listing):
        args.error("Provide at most 100 numeric --source-listing values")
    if options.ocr_limit < 0 or (options.ocr_only and options.ocr_limit == 0):
        args.error("Provide a positive --ocr-limit for --ocr-only")
    if options.ocr_only and (options.publish or options.output is not None):
        args.error("--ocr-only cannot write a preview")
    if not (options.publish or options.output is not None or options.ocr_only):
        args.error("Choose --output, --publish or --ocr-only")
    if options.publish and (options.limit is not None or options.source_listing):
        args.error("Restricted builds may only be written to a local output directory")

    cars, references, s3, bucket = connect_storage(
        options.region, options.cars_table, options.reference_table, options.r2_secret, for_writes=options.publish,
    )
    salt = id_key(s3, bucket) if options.publish else os.urandom(32)
    with tempfile.TemporaryDirectory(prefix="bcar-geo-preview-") as work:
        base = Path(work)
        assets = base / "assets"
        assets.mkdir(mode=0o700)
        catalog, reports = prepare_catalog(
            cars, references, object_reader(s3, bucket), assets, salt, options.source_listing, options.limit,
            tables_for_worker=lambda: connect_tables(options.region, options.cars_table, options.reference_table),
            include_reports=not options.ocr_only,
        )
        stats, exclusions = review_gallery(
            catalog["listings"], s3, bucket, limit=options.ocr_limit, persist=options.publish,
        )
        print(f"GEO photo review {json.dumps(stats, sort_keys=True)}", flush=True)
        if options.ocr_only:
            return
        source = base / "catalog.json"
        source.write_text(json.dumps(catalog, ensure_ascii=False))
        output = options.output.resolve() if options.output else base / "site"
        arguments = f'--private-r2 "{source}" "{assets}" "{output}"'
        subprocess.run(["./gradlew", "--no-daemon", ":geo-publisher:run", f"--args={arguments}"], check=True)
        if options.publish:
            publish(s3, bucket, output, photo_exclusions={"listings": exclusions, "pending": stats["pending"]})
        print(f"Prepared {len(catalog['listings'])} active listings with archived photos and {reports} inspection reports.")


if __name__ == "__main__":
    main()
