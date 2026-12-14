"""Publish only approved active listings and reviewed assets to BCAR Motors."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

from botocore.exceptions import BotoCoreError, ClientError
from PIL import Image

from geo_attach_inspection_archives import (
    REPORT, SNAPSHOT, connect_storage, object_reader, read_verified, snapshot_matches,
)
from geo_approval_candidates import SOURCE, approved_group_members, listing_source
from geo_preview_release import (
    MISSING, current_release, digest, get_optional, id_key, json_bytes, publish, read_body, released_json, switch_release,
)
from geo_refresh_preview import HASH, RELEASE_INPUT, listing_for, matching_photos, public_listing_id, release_input, scan_live_inventory

ORIGIN = "https://bcarmotors.com/"
PREFIX = "geo-public/inventory"
APPROVALS = "geo-public/approvals.json"
REPORT_PAGES = "geo-public/report-pages"
PUBLIC_ID = re.compile(r"v[a-f0-9]{21}")
PAGE_FILE = re.compile(r"([a-f0-9]{64})\.(jpg|png)")


def is_hash(value):
    return isinstance(value, str) and HASH.fullmatch(value) is not None


def read_approvals(client, bucket):
    response = get_optional(client, bucket, APPROVALS)
    if response is None:
        return {}, {}, None
    data = json.loads(read_body(response))
    if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("listings"), dict):
        raise ValueError("Invalid public approval manifest")
    for public_id, approval in data["listings"].items():
        if not PUBLIC_ID.fullmatch(public_id) or not isinstance(approval, dict):
            raise ValueError("Invalid public listing approval")
        photos = approval.get("photos")
        if not isinstance(photos, list) or not all(is_hash(photo) for photo in photos):
            raise ValueError("Public approval must identify the approved photos by SHA-256")
        source = approval.get("source")
        if source is not None and (not isinstance(source, str) or not SOURCE.fullmatch(source)):
            raise ValueError("Invalid source for a public listing approval")
        report = approval.get("inspection")
        if report is not None:
            if not isinstance(report, dict) or not all(is_hash(report.get(field)) for field in ("originalSha256", "zipSha256")):
                raise ValueError("Public inspection approval must identify the original and ZIP")
            pages = report.get("pages")
            if (
                not isinstance(pages, list) or not 0 < len(pages) <= 20
                or any(not isinstance(page, str) or not PAGE_FILE.fullmatch(page) for page in pages)
                or len(set(pages)) != len(pages)
            ):
                raise ValueError("Invalid reviewed inspection pages")
    groups = data.get("groups", {})
    if not isinstance(groups, dict) or any(not SOURCE.fullmatch(source) or not is_hash(value) for source, value in groups.items()):
        raise ValueError("Invalid source approval snapshots")
    return data["listings"], groups, response["ETag"].strip('"')


def approved_report(rows, approval, read_object, assets, source_id):
    original = max((row for row in rows if row["type"] == REPORT), key=lambda row: row["collectedAt"], default=None)
    if (
        original is None or original["sha256"] != approval["originalSha256"]
        or original["contentType"] not in ("text/html", "application/xhtml+xml")
    ):
        return None
    snapshot = next((
        row for row in rows
        if row["type"] == SNAPSHOT and row["contentType"] == "application/zip" and row["sha256"] == approval["zipSha256"]
    ), None)
    if snapshot is None:
        return None

    hashes = []
    try:
        read_verified(original, read_object)
        if not snapshot_matches(read_verified(snapshot, read_object), original["sha256"]):
            return None
        for page in approval["pages"]:
            expected, suffix = PAGE_FILE.fullmatch(page).groups()
            body = read_object(f"{REPORT_PAGES}/{page}")
            if digest(body) != expected:
                return None
            with Image.open(BytesIO(body)) as image:
                if image.format != ("JPEG" if suffix == "jpg" else "PNG"):
                    return None
                image.verify()
            with tempfile.NamedTemporaryFile(dir=assets, delete=False) as temp:
                temp.write(body)
            Path(temp.name).replace(assets / page)
            hashes.append(expected)
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        return None
    except ClientError as error:
        if error.response["Error"]["Code"] not in MISSING:
            raise
        return None
    return {
        "pages": approval["pages"],
        "pageSha256": hashes,
        "provenance": {"form": "KR_MOLIT_FORM_82", "sourceListingId": source_id, "originalSha256": original["sha256"]},
    }


def prepare_catalog(inventory, approvals, read_object, assets, salt, groups=None):
    vehicles, pointers, photos, reports = inventory
    groups = groups or {}

    def project(key):
        vehicle = vehicles[key]
        if vehicle.get("isActive") is not True:
            return None
        source = listing_source(vehicle)
        public_id = public_listing_id(vehicle, salt)
        approval = approvals.get(public_id, groups.get(source, {}).get(public_id))
        if approval is None or approval.get("source", source) != source:
            return None
        authorized = set(approval["photos"])
        matched = matching_photos(vehicle, pointers.get(key), photos.get(key, ()))
        listing = listing_for(vehicle, [(order, row) for order, row in matched if row["sha256"] in authorized], salt)
        if listing is None:
            return None
        listing.pop("sourceVehicleNumber")
        if approval.get("inspection"):
            report = approved_report(reports.get(key, ()), approval["inspection"], read_object, assets, key[0])
            if report is not None:
                listing["inspectionReport"] = report
        return listing

    with ThreadPoolExecutor(max_workers=16) as pool:
        listings = sorted(
            (item for item in pool.map(project, vehicles) if item is not None),
            key=lambda listing: listing["publicId"],
        )
    return {"site": {"baseUrl": ORIGIN, "consultationInbox": True}, "listings": listings}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--region", default="ap-northeast-2")
    parser.add_argument("--cars-table", default="bcar-prod-cars")
    parser.add_argument("--reference-table", default="bcar-prod-asset-references")
    parser.add_argument("--r2-secret", default="bcar-prod-asset-r2")
    options = parser.parse_args()
    _, _, client, bucket = connect_storage(
        options.region, options.cars_table, options.reference_table, options.r2_secret, for_writes=True,
    )
    publish_inventory(options, client, bucket)


def publish_inventory(options, client, bucket):
    approvals, groups, revision = read_approvals(client, bucket)
    requested = os.environ.get("GEO_APPROVAL_REVISION")
    if requested and requested != revision:
        print("A newer approval request superseded this build.")
        return

    def progress(stage, **fields):
        if not revision:
            return
        try:
            client.put_object(
                Bucket=bucket, Key=f"geo-public/progress/{revision}.json",
                Body=json_bytes({
                    "stage": stage, "at": int(time.time() * 1000),
                    "attempt": int(os.environ.get("GEO_APPROVAL_ATTEMPT", 1)), **fields,
                }),
                ContentType="application/json", CacheControl="no-store",
            )
        except (ClientError, BotoCoreError):
            print("Could not record publication progress.", flush=True)

    progress("checking")
    read_object = object_reader(client, bucket)
    group_members = approved_group_members(groups, read_object)
    previous = current_release(client, bucket, prefix=PREFIX)

    def check_approvals():
        _, _, current = read_approvals(client, bucket)
        if current != revision:
            raise ValueError("Public approvals changed during this build. Run it again with the current manifest.")

    with tempfile.TemporaryDirectory(prefix="bcar-geo-public-") as directory:
        root = Path(directory)
        assets = root / "assets"
        assets.mkdir(mode=0o700)
        inventory = (
            scan_live_inventory(options.cars_table, options.reference_table, options.region)
            if approvals or group_members else ({}, {}, {}, {})
        )
        catalog = prepare_catalog(inventory, approvals, read_object, assets, id_key(client, bucket), group_members)
        rendered_input = release_input(catalog, {}, {})
        if rendered_input == released_json(client, bucket, previous, RELEASE_INPUT, prefix=PREFIX):
            if revision and previous.pointer.get("approvalRevision") != revision:
                # The current files already match, including when a decision
                # was saved again or all the approved vehicles became inactive.
                ids = released_json(client, bucket, previous, "_geo-listings.json", prefix=PREFIX)
                pointer = dict(previous.pointer, approvalRevision=revision, listingCount=len(ids))
                switch_release(client, bucket, PREFIX, previous, pointer, check_approvals)
            print("BCAR Motors release is current.")
            return
        progress("rendering", count=len(catalog["listings"]))
        source = root / "catalog.json"
        source.write_bytes(json_bytes(catalog))
        output = root / "site"
        arguments = f'--public-r2 "{source}" "{assets}" "{output}"'
        subprocess.run(["./gradlew", "--no-daemon", ":geo-publisher:run", f"--args={arguments}"], check=True)
        listing_count = len(json.loads((output / "_geo-listings.json").read_bytes()))
        progress("publishing", count=listing_count)
        (output / RELEASE_INPUT).write_bytes(json_bytes(rendered_input))
        photo_routes = {
            f"photos/{photo['file']}": photo["file"].split(".", 1)[0]
            for listing in catalog["listings"] for photo in listing["photos"]
        }
        publish(
            client, bucket, output, prefix=PREFIX, previous=previous,
            photo_routes=photo_routes, before_switch=check_approvals,
            approval_revision=revision, listing_count=listing_count,
            progress=lambda done, total: progress("publishing", count=listing_count, done=done, total=total),
        )
    reports = sum("inspectionReport" in listing for listing in catalog["listings"])
    print(f"BCAR Motors release has {listing_count} approved listings and {reports} reviewed inspection reports.")


if __name__ == "__main__":
    main()
