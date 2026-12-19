"""Publish only approved active listings and reviewed assets to BCAR Motors."""

import argparse
from collections import Counter
from geo_preview_release import retry_connection
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

from botocore.exceptions import BotoCoreError, ClientError

from geo_attach_inspection_archives import connect_storage, object_reader
from geo_disclosures import checked_liens, vehicle_options
from geo_thumbnails import CARD_DIR, approved_covers, card_routes, prepare_home
from geo_approval_candidates import SOURCE, approved_group_members, listing_source
from geo_preview_release import (
    current_release, get_optional, id_key, json_bytes, publish, read_body, released_json, switch_release,
)
from geo_refresh_preview import (
    HASH, RELEASE_INPUT, REPORT_CACHE, listing_for, matching_photos, public_listing_id, release_input,
    report_renderer_digest, report_view, scan_live_inventory,
)

ORIGIN = "https://bcarmotors.com/"
BUSINESS_DEFAULTS = Path(__file__).resolve().parents[1] / "geo-publisher/pages/src/business.json"
PREFIX = "geo-public/inventory"
APPROVALS = "geo-public/approvals.json"
PUBLIC_ID = re.compile(r"v[a-f0-9]{21}")


def is_hash(value):
    return isinstance(value, str) and HASH.fullmatch(value) is not None


def read_approvals(client, bucket):
    response = get_optional(client, bucket, APPROVALS)
    if response is None:
        return {}, {}, None, {}, {}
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
    groups = data.get("groups", {})
    if not isinstance(groups, dict) or any(not SOURCE.fullmatch(source) or not is_hash(value) for source, value in groups.items()):
        raise ValueError("Invalid source approval snapshots")
    return data["listings"], groups, response["ETag"].strip('"'), data.get("business", {}), data.get("sellers", {})


def trade_details(detail, business_name):
    """A mirror's direct sale need not be a direct sale by our dealership."""
    trade = detail.get("tradeType")
    dealer = detail.get("sellingDealer")
    dealer = dealer.strip() if isinstance(dealer, str) else ""
    normalized = "".join(dealer.split())
    if not business_name.strip() or normalized in {"개인", "개인판매자", "개인소유", "없음", "미확인", "미정", "정보없음"}:
        return {}
    if not any(char.isalpha() for char in normalized):
        return {}
    same_business = normalized == "".join(business_name.split())
    if trade == "직접매도":
        return {"trade": trade} if same_business else {}
    if trade == "매매알선" and not same_business:
        return {"trade": trade, "ownerDealer": dealer}
    return {}


def prepare_catalog(inventory, approvals, read_object, assets, salt, groups=None, *,
                    preview=None, cached=None, sellers=None, business=None, reasons=None):
    vehicles, pointers, photos, reports = inventory
    groups = groups or {}
    cached = cached or {}
    renderer_digest = report_renderer_digest()
    profile = json.loads(BUSINESS_DEFAULTS.read_text(encoding="utf-8")) | (business or {})

    missing_trade = object()
    missing_options, missing_liens, missing_year = object(), object(), object()
    now = datetime.now(timezone.utc)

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
        detail = vehicle["detail"]
        listing["seller"] = trade_details(detail, profile["name"])
        if not listing["seller"]:
            return missing_trade
        seller = (sellers or {}).get(public_id)
        override = seller["fields"].get("options") if seller and seller.get("source") == source else None
        if override is not None:
            listing["options"] = vehicle_options(detail, override)
        if not listing["options"]:
            # A legacy [] may also mean the collector could not read the table.
            if (detail.get("sourceOptionsEmpty") is not True or detail.get("options") != []
                    or (override is not None and (not isinstance(override, str) or override.strip()))):
                return missing_options
            listing["sourceOptionsEmpty"] = True
        liens = checked_liens(detail, now)
        if not liens:
            return missing_liens
        listing.update(liens)
        archive, _, reused, _ = report_view(
            listing, reports.get(key, ()), read_object, assets, renderer_digest, preview, cached,
        )
        if not archive or not archive.get("snapshot"):
            return None
        if not listing.get("modelYear"):
            return missing_year
        listing.pop("sourceVehicleNumber")
        listing["inspectionArchive"] = archive
        listing["registrationNumber"] = vehicle["carNumber"]
        listing["presentationNumber"] = detail.get("presentationNumber")
        return listing, reused

    projected = []
    excluded = no_options = no_liens = no_year = 0
    with ThreadPoolExecutor(max_workers=24) as pool:
        for key, item in zip(vehicles, pool.map(project, vehicles)):
            if reasons is not None:
                reason = "candidate"
                if item is missing_trade:
                    reason = "trade"
                elif item is missing_options:
                    reason = "options" if vehicles[key]["detail"].get("disclosureCheckedAt") else "not_refreshed"
                elif item is missing_liens:
                    reason = "liens"
                elif item is missing_year:
                    reason = "report_year"
                elif item is None:
                    reason = "approval_photo_or_zip"
                reasons[public_listing_id(vehicles[key], salt)] = reason
            if item is missing_trade:
                excluded += 1
            elif item is missing_options:
                no_options += 1
            elif item is missing_liens:
                no_liens += 1
            elif item is missing_year:
                no_year += 1
            elif item is not None:
                projected.append(item)
    projected.sort(key=lambda item: item[0]["publicId"])
    print(f"Excluded for missing or conflicting trade information: {excluded} (before ZIP checks).")
    print(f"Additional exclusions: options={no_options}, liens={no_liens}, report year={no_year}.")
    return {
        "site": {"baseUrl": ORIGIN, "consultationInbox": True, "analyticsEnabled": True, "business": profile},
        "listings": [listing for listing, _ in projected],
        "reusedInspectionViews": [listing["publicId"] for listing, reused in projected if reused],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--region", default="ap-northeast-2")
    parser.add_argument("--cars-table", default="bcar-prod-cars")
    parser.add_argument("--reference-table", default="bcar-prod-asset-references")
    parser.add_argument("--r2-secret", default="bcar-prod-asset-r2")
    parser.add_argument("--dry-run", action="store_true", help="Render and count eligible listings without writing to storage")
    options = parser.parse_args()
    _, _, client, bucket = connect_storage(
        options.region, options.cars_table, options.reference_table, options.r2_secret, for_writes=not options.dry_run,
    )
    publish_inventory(options, client, bucket)


def publish_inventory(options, client, bucket):
    dry_run = getattr(options, "dry_run", False)
    approvals, groups, revision, business, sellers = read_approvals(client, bucket)
    requested = os.environ.get("GEO_APPROVAL_REVISION")
    if requested and requested != revision:
        print("A newer approval request superseded this build.")
        return

    def progress(stage, **fields):
        if dry_run or not revision:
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
    reader = object_reader(client, bucket)
    read_object = (lambda k: retry_connection(lambda: reader(k))) if dry_run else reader
    reasons = {} if dry_run else None
    group_members = approved_group_members(groups, read_object)
    previous = current_release(client, bucket, prefix=PREFIX)

    def check_approvals():
        _, _, current, _, _ = read_approvals(client, bucket)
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
        preview = current_release(client, bucket)
        cached = released_json(client, bucket, preview, REPORT_CACHE)
        catalog = prepare_catalog(
            inventory, approvals, read_object, assets, id_key(client, bucket, read_only=dry_run), group_members,
            preview=preview, cached=cached, sellers=sellers, business=business, reasons=reasons,
        )
        # Pin only the viewer hashes selected above. Never follow a moving preview pointer at request time.
        report_routes = {
            path: preview.routes[path]
            for public_id in catalog["reusedInspectionViews"]
            for path in [f"reports/{public_id}/index.html"]
        }
        rendered_input = release_input(catalog, report_routes, {"cardProfile": CARD_DIR})
        if not dry_run and rendered_input == released_json(client, bucket, previous, RELEASE_INPUT, prefix=PREFIX):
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
        published = set(json.loads((output / "_geo-listings.json").read_bytes()))
        listing_count = len(published)
        viewers = set(report_routes) | {file.relative_to(output).as_posix() for file in (output / "reports").glob("*/index.html")}
        if viewers != {f"reports/{public_id}/index.html" for public_id in published}:
            raise ValueError("Every public listing must have exactly one verified ZIP viewer")
        reports = len(viewers)
        if dry_run:
            check_approvals()
            before = (previous.pointer or {}).get("listingCount", 0)
            qualifying = [l for l in catalog["listings"] if l["publicId"] in published]
            print("Verified lien distribution", {
                "no_lien": sum(not (l["hasSeizure"] or l["hasMortgage"]) for l in qualifying),
                "seizure_only": sum(l["hasSeizure"] and not l["hasMortgage"] for l in qualifying),
                "mortgage_only": sum(l["hasMortgage"] and not l["hasSeizure"] for l in qualifying),
                "both": sum(l["hasSeizure"] and l["hasMortgage"] for l in qualifying),
                "missing_presentation": sum(not (l.get("presentationNumber") or "").strip() for l in qualifying),
            })
            prior_ids = set(released_json(client, bucket, previous, "_geo-listings.json", prefix=PREFIX))
            causes = Counter(reasons.get(pid, "inactive") for pid in prior_ids - published)
            print("Prior listings held by first exclusion", dict(causes))
            print("Listing comparison", {"current": len(prior_ids), "retained": len(published & prior_ids),
                  "held": len(prior_ids - published), "new": len(published - prior_ids)})
            print(f"Dry run: {before} current, {listing_count} eligible, {reports} ZIP viewers. No changes published.")
            return listing_count
        covers = approved_covers(catalog["listings"], published)
        hot_paths = prepare_home(output, covers, read_object, client, bucket)
        progress("publishing", count=listing_count)
        (output / RELEASE_INPUT).write_bytes(json_bytes(rendered_input))
        photo_routes = {
            f"photos/{photo['file']}": photo["file"].split(".", 1)[0]
            for listing in catalog["listings"] if listing["publicId"] in published for photo in listing["photos"]
        }
        with ThreadPoolExecutor(max_workers=40) as pool:
            thumbnails = card_routes(client, bucket, PREFIX, previous, covers, read_object, pool)
            publish(
                client, bucket, output, prefix=PREFIX, previous=previous,
                photo_routes=photo_routes, report_routes=report_routes, before_switch=check_approvals,
                derived_routes=thumbnails, derived_count=len(covers), hot_paths=hot_paths,
                approval_revision=revision, listing_count=listing_count,
                progress=lambda done, total: progress("publishing", count=listing_count, done=done, total=total),
            )
    print(f"BCAR Motors release has {listing_count} approved listings and {reports} ZIP viewers ({len(report_routes)} reused).")


if __name__ == "__main__":
    main()
