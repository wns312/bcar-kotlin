"""Build the private GEO inventory from current vehicles and their archive references."""

import argparse
from collections import defaultdict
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
import zlib
from threading import local

from geo_attach_inspection_archives import (
    REPORT, SNAPSHOT, archive_files, attach_archives, connect_storage, connect_tables, object_reader, read_verified,
)
from geo_approval_candidates import listing_source, prepare_candidates
from geo_detail_cache import prepare_details
from geo_option_review import read_pending, review_options, save_pending
from geo_disclosures import report_disclosures, vehicle_options
from geo_photo_review import review_gallery
from geo_preview_release import (
    MISSING, PREFIX, current_release, digest, fingerprint, id_key, json_bytes, publish, released_json, retry_connection,
    update_preview_review,
)
from botocore.exceptions import ClientError

ORIGIN = "https://inventory.bcar-geo-inventory-review.pages.dev/"
PHOTO_TYPES = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"}
HASH = re.compile(r"[0-9a-f]{64}")
SOURCE_ID = re.compile(r"[0-9]+")
VEHICLE_FIELDS = "carNumber,detailPageNum,isActive,agency,company,title,price,#d"
REPORT_CACHE = "_geo-report-views.json"
RELEASE_INPUT = "_geo-release-input.json"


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
    pointer = references.get_item(
        Key={"listingId": "asset-current:" + source_id, "referenceId": hashlib.sha256(plate.encode()).hexdigest()},
        ConsistentRead=True,
    ).get("Item")
    rows = read_pages(
        references.query,
        KeyConditionExpression="listingId = :listing",
        FilterExpression="carNumber = :plate AND #kind = :photo",
        ExpressionAttributeNames={"#kind": "type", "#order": "order"},
        ExpressionAttributeValues={":listing": source_id, ":plate": plate, ":photo": "VEHICLE_IMAGE"},
        ProjectionExpression="#order, sourceUrl, sha256, objectKey, contentType, collectedAt",
        ConsistentRead=True,
    )
    return matching_photos(vehicle, pointer, rows)


def matching_photos(vehicle, pointer, rows):
    urls = vehicle["detail"].get("images") or []
    if not urls or not all(isinstance(url, str) for url in urls):
        return []
    if pointer is not None and (
        pointer.get("carNumber") != vehicle["carNumber"] or pointer.get("photoListHash") != photo_list_hash(urls)
    ):
        return []
    versions = pointer.get("versionsByOrder", {}) if pointer is not None else None
    candidates = {}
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


def public_listing_id(vehicle, salt):
    token = f'{vehicle["carNumber"]}\0{vehicle["detailPageNum"]}'.encode()
    return "v" + hmac.new(salt, token, hashlib.sha256).hexdigest()[:21]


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
    return {
        "publicId": public_listing_id(vehicle, salt), "active": True, "approvedForPublicDisplay": True,
        "manufacturer": brand, "model": model, "priceManwon": price, "mileageKm": distance,
        "firstRegistration": registered, "fuel": fuel, "body": body, "verifiedAt": observed,
        "options": vehicle_options(detail),
        "transmission": detail.get("gearBox") or "", "color": detail.get("color") or "",
        "sourceVehicleNumber": vehicle["carNumber"],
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
            attach_archives({"listings": [entry]}, current_cars, current_references, read_object, assets, snapshots_only=True)
            if include_reports else 0
        )
        if attached:
            archive = entry["inspectionArchive"]
            body = (assets / archive["original"]["file"]).read_bytes()
            registration, archive["history"] = report_disclosures(body, latest["carNumber"])
            entry.update(registration or {})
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


def active_inventory(rows):
    # Count problems before the detail requirement hides them. Use the same
    # attribute-existence check for eligibility and emit no per-car values.
    vehicles = {}
    active = damaged = missing = 0
    for row in rows:
        number = row.get("carNumber")
        if not number or number.startswith("_") or row.get("isActive") is not True:
            continue
        active += 1
        damaged += "\ufffd" in number
        if "detail" not in row:
            missing += 1
            continue
        if SOURCE_ID.fullmatch(row.get("detailPageNum") or ""):
            vehicles[("thebestcar:" + row["detailPageNum"], number)] = row
    print(f"GEO active keys: {active} active, {damaged} with replacement characters, {missing} missing details",
          flush=True)
    return vehicles


def scan_live_inventory(cars_name, references_name, region):
    primary_gate = "asset-request-gate:thebestcar"

    def scan(name, segment, count, **request):
        tables = connect_tables(region, cars_name, references_name)
        table = tables[0 if name == cars_name else 1]
        return list(read_pages(table.scan, Segment=segment, TotalSegments=count, ConsistentRead=True, **request))

    with ThreadPoolExecutor(max_workers=12) as pool:
        cars = [pool.submit(
            scan, cars_name, segment, 4,
            ProjectionExpression=VEHICLE_FIELDS, FilterExpression="isActive = :on",
            ExpressionAttributeNames={"#d": "detail"}, ExpressionAttributeValues={":on": True},
        ) for segment in range(4)]
        references = [pool.submit(
            scan, references_name, segment, 8,
            ProjectionExpression="listingId,referenceId,carNumber,photoListHash,versionsByOrder,sourceUrl,#t,#o,sha256,objectKey,contentType,collectedAt,sizeBytes,pausedStatus",
            FilterExpression="begins_with(listingId, :source) OR begins_with(listingId, :pointer) OR listingId = :gate",
            ExpressionAttributeNames={"#t": "type", "#o": "order"},
            ExpressionAttributeValues={":source": "thebestcar:", ":pointer": "asset-current:thebestcar:", ":gate": primary_gate},
        ) for segment in range(8)]
        vehicles = active_inventory(row for page in cars for row in page.result())
        pointers, photos, reports = {}, defaultdict(list), defaultdict(list)
        pause_status = "0"
        for page in references:
            for row in page.result():
                partition = row["listingId"]
                if partition == primary_gate:
                    if row.get("referenceId") == "source":
                        pause_status = str(row.get("pausedStatus", 0))
                    continue
                key = partition.removeprefix("asset-current:"), row.get("carNumber")
                vehicle = vehicles.get(key)
                if vehicle is None:
                    continue
                if partition.startswith("asset-current:"):
                    if row["referenceId"] == hashlib.sha256(vehicle["carNumber"].encode()).hexdigest():
                        pointers[key] = row
                elif row.get("type") == "VEHICLE_IMAGE":
                    photos[key].append(row)
                elif row.get("type") in (REPORT, SNAPSHOT) and row.get("sourceUrl") == vehicle["detail"].get("carCheckSrc"):
                    reports[key].append(row)
        if re.fullmatch(r"0|[45][0-9]{2}", pause_status):
            print(f"GEO source gate: thebestcar pause status {pause_status}", flush=True)
    return vehicles, pointers, photos, reports


def report_renderer_digest():
    root = Path(__file__).resolve().parent.parent
    kotlin = root / "geo-publisher/src/main/kotlin/jyk/bcar/geo"
    return digest(
        (kotlin / "ArchivedInspectionPublisher.kt").read_bytes()
        + (kotlin / "InspectionBody.kt").read_bytes()
        + (kotlin / "InspectionForm.kt").read_bytes()
        + (root / "geo-publisher/src/main/resources/static/inspection.css").read_bytes()
        + (root / "geo-publisher/src/main/resources/templates/inspection-sheet.html").read_bytes()
        + (root / "geo-publisher/src/main/resources/templates/inspection-report.html").read_bytes()
        + (root / "tools/geo_attach_inspection_archives.py").read_bytes()
    )


def report_view(listing, choices, read_object, assets, renderer_digest, previous, cached):
    """Reuse a rendered ZIP only for this listing and the exact current set of archive references."""
    if not any(row["type"] == SNAPSHOT and row["contentType"] == "application/zip" for row in choices):
        return None, None, False, False
    source_id = listing["sourceListingId"]
    original = max((row for row in choices if row["type"] == REPORT), key=lambda row: row["collectedAt"], default=None)
    if not original or original["contentType"] not in ("text/html", "application/xhtml+xml"):
        return None, None, False, False
    portable = [
        [row["type"], row["contentType"], row["sha256"], row["objectKey"], str(row["sizeBytes"]), row["collectedAt"]]
        for row in choices
    ]
    fingerprint = digest(json_bytes([renderer_digest, sorted(portable)]))
    public_id = listing["publicId"]
    view_path = f"reports/{public_id}/index.html"
    prior = cached.get(public_id, {})
    archive = prior.get("archive", {})
    snapshot = archive.get("snapshot") or {}
    reuse = (
        prior.get("fingerprint") == fingerprint and previous and HASH.fullmatch(previous.routes.get(view_path, ""))
        and HASH.fullmatch(previous.routes.get(f"cars/{public_id}/index.html", ""))
        and archive.get("sourceListingId") == source_id
        and archive.get("original", {}).get("sha256") == original["sha256"]
        and snapshot.get("contentType") == "application/zip"
        and any(row["type"] == SNAPSHOT and row["contentType"] == "application/zip"
                and row["sha256"] == snapshot.get("sha256") for row in choices)
    )
    try:
        files = archive if reuse else archive_files(source_id, choices, read_object, assets, snapshots_only=True)
        if files:
            # A viewer cached before history extraction needs only the verified original, not a new ZIP.
            if reuse and "registration" in prior and "history" in archive:
                registration = prior["registration"]
            else:
                body = read_verified(original, read_object) if reuse else (assets / files["original"]["file"]).read_bytes()
                registration, history = report_disclosures(body, listing["sourceVehicleNumber"])
                files = dict(files, history=history)
            if registration:
                listing["modelYear"] = registration["modelYear"]
                listing["firstRegistration"] = registration["firstRegistration"]
    except (ValueError, EOFError, zlib.error):
        return None, None, False, True
    except ClientError as error:
        if error.response["Error"]["Code"] not in MISSING:
            raise
        return None, None, False, True
    return files, fingerprint, reuse, False


def stage_reused_reports(catalog, preview, read_object, assets):
    """Fetch small, immutable preview details only after the unchanged-release fast path."""
    def stage(public_id):
        if not re.fullmatch(r"v[a-f0-9]{21}", public_id):
            raise ValueError("Invalid inspection listing ID")
        key = preview.routes[f"cars/{public_id}/index.html"]
        if not HASH.fullmatch(key):
            raise ValueError("Invalid preview detail reference")
        body = retry_connection(lambda: read_object(f"{PREFIX}/objects/{key}"))
        if fingerprint(body, "text/html; charset=utf-8") != key:
            raise ValueError("Inspection preview integrity check failed")
        (assets / f"preview-{public_id}.html").write_bytes(body)

    reused = set(catalog.get("reusedDetails", ()))
    with ThreadPoolExecutor(max_workers=24) as pool:
        list(pool.map(stage, (pid for pid in catalog["reusedInspectionViews"] if pid not in reused)))


def prepare_release_inventory(inventory, read_object, assets, salt, previous, cached):
    vehicles, pointers, photos, reports = inventory
    renderer_digest = report_renderer_digest()
    cache = {}
    reused_paths = []
    reused_ids = []
    catalog = {"site": {"baseUrl": ORIGIN, "analyticsEnabled": True, "consultationInbox": True}, "listings": []}

    no_photos = object()

    def project(key):
        vehicle = vehicles[key]
        matched = matching_photos(vehicle, pointers.get(key), photos.get(key, ()))
        if not matched:
            return no_photos
        listing = listing_for(vehicle, matched, salt)
        if listing is None:
            return None
        listing["approvalSource"] = listing_source(vehicle)
        choices = reports.get(key, ())
        return listing, *report_view(listing, choices, read_object, assets, renderer_digest, previous, cached)

    rejected = missing_photos = 0
    with ThreadPoolExecutor(max_workers=24) as pool:
        for item in pool.map(project, vehicles):
            if item is no_photos:
                missing_photos += 1
                continue
            if item is None:
                continue
            listing, archive, fingerprint, reuse, invalid = item
            listing.pop("sourceVehicleNumber")
            rejected += invalid
            catalog["listings"].append(listing)
            if archive:
                public_id = listing["publicId"]
                listing["inspectionArchive"] = archive
                registration = None
                if "modelYear" in listing:
                    registration = {key: listing[key] for key in ("modelYear", "firstRegistration")}
                cache[public_id] = {"fingerprint": fingerprint, "archive": archive, "registration": registration}
                if reuse:
                    reused_ids.append(public_id)
                    reused_paths.append(f"reports/{public_id}/index.html")

    catalog["listings"].sort(key=lambda listing: listing["publicId"])
    catalog["reusedInspectionViews"] = reused_ids
    print(f"GEO inventory counts: {len(vehicles)} active details, {len(photos)} with photo references, "
          f"{len(vehicles) - missing_photos} matched, {len(catalog['listings'])} valid", flush=True)
    print(f"GEO ZIP views: {len(cache)} verified, including {len(reused_ids)} reused, {rejected} archive errors.", flush=True)
    return catalog, len(cache), cache, reused_paths


def release_input(catalog, cache, render_options=None):
    root = Path(__file__).resolve().parent.parent
    renderer_files = sorted(path for path in (root / "geo-publisher/src/main").rglob("*") if path.is_file())
    source_version = [digest(path.read_bytes()) for path in renderer_files]
    published_input = {key: value for key, value in catalog.items() if key != "reusedInspectionViews"}
    return {"sha256": digest(json_bytes([source_version, published_input, cache, render_options]))}


def main(argv=None, *, load_inventory=scan_live_inventory):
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
    options = args.parse_args(argv)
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
        previous = current_release(s3, bucket) if options.publish else None
        if previous is not None:
            cached = released_json(s3, bucket, previous, REPORT_CACHE)
            inventory = load_inventory(options.cars_table, options.reference_table, options.region)
            catalog, reports, cache, reused_paths = prepare_release_inventory(
                inventory,
                object_reader(s3, bucket), assets, salt, previous, cached,
            )
        else:
            catalog, reports = prepare_catalog(
                cars, references, object_reader(s3, bucket), assets, salt, options.source_listing, options.limit,
                tables_for_worker=lambda: connect_tables(options.region, options.cars_table, options.reference_table),
                include_reports=not options.ocr_only,
            )
        if previous is not None:
            pending = review_options(inventory[0], catalog["listings"], lambda v: public_listing_id(v, salt),
                                     read_pending(s3, bucket, previous, PREFIX))
        stats, exclusions = review_gallery(
            catalog["listings"], s3, bucket, limit=options.ocr_limit, persist=options.publish,
        )
        print(f"GEO photo review {json.dumps(stats, sort_keys=True)}", flush=True)
        if options.ocr_only:
            return
        if options.publish:
            photo_exclusions = {"listings": exclusions, "pending": stats["pending"]}
            previous_review = (previous.pointer or {}).get("approvalReview")
            approval_review = prepare_candidates(s3, bucket, catalog["listings"], previous_review or {})
            print(f"Public approval review has {sum(group['count'] for group in approval_review.values())} candidates.", flush=True)
            # Gallery filtering has already removed blocked photos. Counts and
            # approval group membership affect the review UI, not the rendered site.
            for listing in catalog["listings"]:
                listing.pop("approvalSource", None)
            rendered_input = release_input(catalog, cache)
            rendered_input["optionReview"] = digest(json_bytes(pending))
            if rendered_input == released_json(s3, bucket, previous, RELEASE_INPUT):
                changed = update_preview_review(s3, bucket, previous, approval_review, photo_exclusions)
                status = "review metadata updated" if changed else "is current"
                print(f"Private GEO {status} at {len(catalog['listings'])} listings and {reports} ZIP views.", flush=True)
                return
            details = prepare_details(s3, bucket, catalog, previous, previous)
            catalog["reusedDetails"] = sorted(details.hits)
            stage_reused_reports(catalog, previous, object_reader(s3, bucket), assets)
        source = base / "catalog.json"
        source.write_text(json.dumps(catalog, ensure_ascii=False))
        output = options.output.resolve() if options.output else base / "site"
        arguments = f'--private-r2 "{source}" "{assets}" "{output}"'
        subprocess.run(["./gradlew", "--no-daemon", ":geo-publisher:run", f"--args={arguments}"], check=True)
        if options.publish:
            published = set(json.loads((output / "_geo-listings.json").read_bytes()))
            restored, detail_index = details.finish(s3, bucket, output, published)
            (output / REPORT_CACHE).write_bytes(json_bytes(cache))
            (output / RELEASE_INPUT).write_bytes(json_bytes(rendered_input))
            publish(
                s3, bucket, output, previous=previous, reused_paths=restored.union(reused_paths),
                detail_index=detail_index,
                photo_exclusions=photo_exclusions, approval_review=approval_review,
                option_review_index=save_pending(s3, bucket, PREFIX, pending),
            )
        print(f"Prepared {len(catalog['listings'])} active listings with archived photos and {reports} inspection reports.")


if __name__ == "__main__":
    main()
