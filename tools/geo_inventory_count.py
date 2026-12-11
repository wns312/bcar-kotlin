"""Read counts from the published GEO release and the current inventory."""

from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import re

import boto3

from geo_attach_inspection_archives import connect_storage
from geo_preview_release import ID_KEY, POINTER, PREFIX, read_body
from geo_refresh_preview import (
    HASH, PHOTO_TYPES, VEHICLE_FIELDS, exact_integer, listing_for, photo_list_hash, read_pages,
)

REGION = "ap-northeast-2"
CARS = "bcar-prod-cars"
REFERENCES = "bcar-prod-asset-references"
VISIBLE_LISTING = re.compile(r"cars/(v[0-9a-f]{21})/index\.html")


def emit(label, data):
    print(label + " " + json.dumps(data, sort_keys=True), flush=True)


def scan_segment(table_name, segment, total, options):
    table = boto3.session.Session().resource("dynamodb", region_name=REGION).Table(table_name)
    return list(read_pages(table.scan, Segment=segment, TotalSegments=total, ConsistentRead=True, **options))


def counted_release(s3, bucket):
    pointer_response = s3.get_object(Bucket=bucket, Key=POINTER)
    pointer = json.loads(read_body(pointer_response))
    if pointer.get("version") != 1:
        raise ValueError("Unknown GEO release")
    def read_index(digest):
        return json.loads(read_body(s3.get_object(Bucket=bucket, Key=f"{PREFIX}/objects/{digest}")))

    def has_zip(key):
        header = read_body(s3.get_object(Bucket=bucket, Key=f"{PREFIX}/objects/{key}", Range="bytes=0-4095"))
        return b"<iframe " in header and b'srcdoc=' in header

    with ThreadPoolExecutor(max_workers=24) as pool:
        routes = dict(item for index in pool.map(read_index, pointer["routes"].values()) for item in index.items())
        ids = [match[1] for path in routes if (match := VISIBLE_LISTING.fullmatch(path))]
        report_keys = [routes[path] for id in ids if (path := f"reports/{id}/index.html") in routes]
        emit("GEO_PUBLISHED", {"listings": len(ids), "record_viewers": len(report_keys)})
        zip_count = sum(pool.map(has_zip, report_keys))
        emit("GEO_PUBLISHED_ZIP", {"listings": zip_count})


def photo_candidates(vehicle, pointer, refs):
    urls = vehicle["detail"].get("images") or []
    if not urls or not all(isinstance(url, str) for url in urls):
        return []
    if pointer is not None and pointer.get("photoListHash") != photo_list_hash(urls):
        return []
    versions = pointer.get("versionsByOrder", {}) if pointer is not None else None
    candidates = defaultdict(dict)
    for row in refs:
        order = exact_integer(row.get("order"))
        digest = row.get("sha256", "")
        if (
            order is not None and 0 <= order < len(urls) and urls[order].strip()
            and row.get("sourceUrl") == urls[order] and HASH.fullmatch(digest)
            and row.get("objectKey") == f"assets/sha256/{digest[:2]}/{digest}"
            and row.get("contentType") in PHOTO_TYPES
            and (versions is None or versions.get(str(order)) == digest)
        ):
            candidates[order][digest] = row
    return [(order, next(iter(rows.values()))) for order, rows in sorted(candidates.items()) if len(rows) == 1]


def eligible_inventory(s3, bucket):
    salt = read_body(s3.get_object(Bucket=bucket, Key=ID_KEY))
    car_options = {
        "ProjectionExpression": VEHICLE_FIELDS,
        "FilterExpression": "isActive = :on AND attribute_exists(#d)",
        "ExpressionAttributeNames": {"#d": "detail"},
        "ExpressionAttributeValues": {":on": True},
    }
    ref_options = {
        "ProjectionExpression": "listingId,carNumber,photoListHash,versionsByOrder,sourceUrl,#t,#o,sha256,objectKey,contentType,collectedAt",
        "FilterExpression": "(begins_with(listingId, :listing) AND #t = :photo) OR begins_with(listingId, :pointer)",
        "ExpressionAttributeNames": {"#t": "type", "#o": "order"},
        "ExpressionAttributeValues": {":listing": "thebestcar:", ":photo": "VEHICLE_IMAGE", ":pointer": "asset-current:thebestcar:"},
    }

    with ThreadPoolExecutor(max_workers=12) as pool:
        car_pages = [pool.submit(scan_segment, CARS, shard, 4, car_options) for shard in range(4)]
        ref_pages = [pool.submit(scan_segment, REFERENCES, shard, 8, ref_options) for shard in range(8)]
        vehicles = {
            ("thebestcar:" + row["detailPageNum"], row["carNumber"]): row
            for page in car_pages for row in page.result()
            if re.fullmatch(r"[0-9]+", row.get("detailPageNum") or "") and not row["carNumber"].startswith("_")
        }
        pointers = {}
        photo_refs = defaultdict(list)
        for page in ref_pages:
            for row in page.result():
                listing = row["listingId"]
                key = listing.removeprefix("asset-current:"), row.get("carNumber")
                if key in vehicles:
                    if listing.startswith("asset-current:"):
                        pointers[key] = row
                    else:
                        photo_refs[key].append(row)

    eligible = 0
    for key, vehicle in vehicles.items():
        photos = photo_candidates(vehicle, pointers.get(key), photo_refs.get(key, ()))
        listing = listing_for(vehicle, photos, salt)
        if listing is not None and all(listing[field].strip() for field in ("manufacturer", "model", "fuel", "body")):
            eligible += 1
    emit("GEO_ELIGIBLE", {"at": datetime.now(timezone.utc).isoformat(), "active_with_detail": len(vehicles), "eligible_with_photo_reference": eligible})


def main():
    _, _, s3, bucket = connect_storage(REGION, CARS, REFERENCES, "bcar-prod-asset-r2")
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(function, s3, bucket) for function in (counted_release, eligible_inventory)]
        for future in futures:
            future.result()


if __name__ == "__main__":
    main()
