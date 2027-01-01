"""Publish only approved active listings and reviewed assets to ChaKey Catch."""

import argparse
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
from geo_detail_cache import prepare_details
from geo_option_review import read_pending, review_options, save_pending, verify_public_options
from geo_disclosures import checked_liens, own_dealer_match, vehicle_options
from geo_indexnow import CUSTOMER_ORIGIN, notify_changes
from geo_thumbnails import CARD_DIR, approved_covers, card_routes, prepare_home
from geo_approval_candidates import SOURCE, approved_group_members, listing_source
from geo_preview_release import (
    POINTER, current_release, digest, get_optional, id_key, json_bytes, publish, read_body, released_json, retry_connection, switch_release,
)
from geo_refresh_preview import (
    HASH, RELEASE_INPUT, REPORT_CACHE, listing_for, matching_photos, public_listing_id, release_input,
    report_renderer_digest, report_view, scan_live_inventory, stage_reused_reports,
)

# Shared by scheduled, approval-triggered and manual builds. Switch the default
# only after the new Pages custom domain has passed HTTPS verification.
DEFAULT_CHAKEY_MODE = "live"
ORIGIN = CUSTOMER_ORIGIN if os.environ.get("GEO_CHAKEY_MODE", DEFAULT_CHAKEY_MODE) == "live" else "https://bcarmotors.com/"
BUSINESS_DEFAULTS = Path(__file__).resolve().parents[1] / "geo-publisher/pages/src/business.json"
PREFIX = "geo-public/inventory"
APPROVALS = "geo-public/approvals.json"
PUBLIC_ID = re.compile(r"v[a-f0-9]{21}")
NUMBER_FILE = "_geo-listing-numbers.json"


def listing_numbers(client, bucket, previous, ids, prior_input):
    """Reserve numbers with the same atomic release as the listings, including withdrawn IDs."""
    existing = released_json(client, bucket, previous, NUMBER_FILE, prefix=PREFIX)
    if not isinstance(existing, dict) or any(
        not PUBLIC_ID.fullmatch(key) or not isinstance(value, str) or not re.fullmatch(r"[1-9][0-9]{6}", value)
        for key, value in existing.items()
    ):
        raise ValueError("Invalid listing number registry")
    used = set(existing.values())
    if len(used) != len(existing):
        raise ValueError("Duplicate listing number")
    required = set(ids)
    if "listingNumbers" in prior_input or NUMBER_FILE in previous.routes:
        if NUMBER_FILE not in previous.routes or prior_input.get("listingNumbers") != digest(json_bytes(existing)):
            raise ValueError("Missing or inconsistent listing number registry")
    else:
        # On migration, also cover old consultation and traffic links, even for sold cars.
        required.update(match[1] for path in previous.routes if (match := re.fullmatch(r"cars/(v[a-f0-9]{21})/index\.html", path)))
        history = (previous.pointer or {}).get("history") or {}

        def history_ids(value):
            if not is_hash(value):
                raise ValueError("Invalid history partition")
            key = f"{PREFIX}/objects/{value}"
            index = retry_connection(lambda: json.loads(read_body(client.get_object(Bucket=bucket, Key=key))))
            if not isinstance(index, dict):
                raise ValueError("Invalid listing history")
            return index.keys()

        with ThreadPoolExecutor(max_workers=12) as pool:
            for archived in pool.map(history_ids, history.get("partitions", {}).values()):
                required.update(archived)

    missing = required.difference(existing)
    if len(used) + len(missing) > 9_000_000:
        raise ValueError("No seven-digit listing numbers available")
    for key in sorted(missing):
        if not PUBLIC_ID.fullmatch(key):
            raise ValueError("Invalid public listing ID")
        offset = int(key[1:], 16) % 9_000_000
        while str(1_000_000 + offset) in used:
            offset = (offset + 1) % 9_000_000
        existing[key] = str(1_000_000 + offset)
        used.add(existing[key])
    return existing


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
    mode = data.get("publicationMode", "snapshot")
    if mode not in ("snapshot", "eligible"):
        raise ValueError("Unrecognized publication mode")
    listings = data["listings"]
    if mode == "eligible":
        # Follow the current photo-filtered review, never raw archive objects. Explicit
        # per-listing withdrawals win even after the image set or source has changed.
        preview = json.loads(read_body(client.get_object(Bucket=bucket, Key=POINTER)))
        review = preview.get("approvalReview")
        if preview.get("version") != 1 or not isinstance(review, dict):
            raise ValueError("Missing publication candidates")
        groups = {}
        for source, group in review.items():
            if not SOURCE.fullmatch(source) or not isinstance(group, dict) or not is_hash(group.get("revision")):
                raise ValueError("Invalid publication candidates")
            groups[source] = group["revision"]
        listings = {pid: decision for pid, decision in listings.items() if not decision["photos"]}
    return listings, groups, response["ETag"].strip('"'), data.get("business", {}), data.get("sellers", {})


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


def listing_trade(vehicle, business_name):
    """Resolve the advertiser's trade without changing the mirror's trade or approval source."""
    detail = vehicle.get("detail") or {}
    if detail.get("ownDealer") is None:
        return trade_details(detail, business_name)
    # The Best confirmed that stock matched by both the draft and selling dealer is sold
    # directly. Never carry a stale marker across a transfer or advertiser change.
    if detail["ownDealer"] == "".join(business_name.split()) and own_dealer_match(vehicle, business_name):
        return {"trade": "직접매도"}
    return {}


def prepare_catalog(inventory, approvals, read_object, assets, salt, groups=None, *,
                    preview=None, cached=None, sellers=None, business=None):
    vehicles, pointers, photos, reports = inventory
    groups = groups or {}
    cached = cached or {}
    renderer_digest = report_renderer_digest()
    profile = json.loads(BUSINESS_DEFAULTS.read_text(encoding="utf-8")) | (business or {})

    required = ("name", "address", "phone", "association", "associationAddress", "associationPhone", "agent", "card")
    if any(not isinstance(profile.get(k), str) or not profile[k].strip() for k in required):
        raise ValueError("Missing advertiser, association or salesperson disclosure")

    missing_trade, missing_registration = object(), object()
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
        listing["seller"] = listing_trade(vehicle, profile["name"])
        if not listing["seller"]:
            return missing_trade
        presentation = detail.get("presentationNumber")
        if not isinstance(presentation, str) or not re.search(r"[0-9]", presentation):
            return missing_registration
        seller = (sellers or {}).get(public_id)
        if seller and seller.get("source") == source:
            listing["options"] = vehicle_options(detail, seller["fields"].get("options"))
        if not listing["options"]:
            return missing_options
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
        listing["presentationNumber"] = presentation.strip()
        return listing, reused

    projected = []
    excluded = no_registration = no_options = no_liens = no_year = 0
    with ThreadPoolExecutor(max_workers=16) as pool:
        for item in pool.map(project, vehicles):
            if item is missing_trade:
                excluded += 1
            elif item is missing_registration:
                no_registration += 1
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
    print(f"Additional exclusions: presentation={no_registration}, options={no_options}, liens={no_liens}, report year={no_year}.")
    return {
        "site": {"baseUrl": ORIGIN, "consultationInbox": True, "analyticsEnabled": True, "business": profile},
        "listings": [listing for listing, _ in projected],
        "reusedInspectionViews": [listing["publicId"] for listing, reused in projected if reused],
    }


def apply_discovery_prices(client, bucket, catalog):
    """Rank by the price a visitor sees. Raw prices still feed the serving layer."""
    policy = json.loads(BUSINESS_DEFAULTS.with_name("price-policy.json").read_text(encoding="utf-8"))
    response = retry_connection(lambda: get_optional(client, bucket, "geo-public/margins.json"))
    bands = policy["bands"]
    version = "default"
    if response is not None:
        saved = json.loads(read_body(response))
        version = response["ETag"].strip('"')
        bands = saved.get("bands")
        if (saved.get("version") != 1 or not isinstance(bands, list) or len(bands) != len(policy["bands"])
                or not all(isinstance(band, dict) and set(band) == {"maxPrice", "domestic", "imported"}
                           and all(type(n) is int and 0 <= n <= 2147483647 for n in band.values())
                           and band["maxPrice"] > (bands[i-1]["maxPrice"] if i else 0)
                           for i, band in enumerate(bands))):
            raise ValueError("Invalid GEO margin bands")
    catalog["site"]["marginVersion"] = version
    for row in catalog["listings"]:
        price = row["priceManwon"]
        column = "imported" if row["manufacturer"].strip().split(" ", 1)[0] in policy["imported"] else "domestic"
        row["sellingPriceManwon"] = price + next((b[column] for b in bands if price <= b["maxPrice"]), 0)


def verify_inspection_history(listings, published, site):
    """Check the final public HTML against the matched original fields without logging vehicle data."""
    checked = both = repairs_without_accident = unknown = 0
    labels = {"X": "교환 (X)", "W": "판금 또는 용접 (W)"}
    for entry in listings:
        public_id = entry["publicId"]
        if public_id not in published:
            continue
        history = entry["inspectionArchive"]["history"]
        accident, simple = history["accident"], history["simpleRepair"]
        repairs = [f'{item["part"]} · {labels[item["code"]]}' for item in history["repairs"]]
        page = (site / "cars" / public_id / "index.html").read_text(encoding="utf-8")
        section = page.partition('id="history-title"')[2].partition("</section>")[0]
        if ("성능기록부 기준" not in section
                or re.findall(r"<dt>(사고이력|단순수리)</dt><dd>([^<]*)</dd>", section) != [("사고이력", accident), ("단순수리", simple)]
                or re.findall(r"<li>([^<]*)</li>", section) != repairs
                or not repairs and "<dt>교환·판금·용접</dt><dd>미확인</dd>" not in section):
            raise ValueError("Public inspection summary differs from verified report fields")
        checked += 1
        both += accident == simple == "있음"
        repairs_without_accident += accident == "없음" and bool(repairs)
        unknown += "미확인" in (accident, simple)
    print(f"Verified inspection summaries: {checked}, both present: {both}, "
          f"repairs with accident absent: {repairs_without_accident}, unknown verdicts: {unknown}", flush=True)


def direct_sale_counts(vehicles, catalog, published):
    """Summarize the final inventory without logging plates, IDs or dealer names."""
    business = catalog["site"]["business"]["name"]
    direct = [
        row["detail"] for row in vehicles.values()
        if row.get("isActive") is True and (row.get("detail") or {}).get("tradeType") == "직접매도"
    ]
    matching = sum(bool(trade_details(detail, business)) for detail in direct)
    # Diagnose corporate suffixes without relaxing the exact advertising identity rule.
    def corporate_name(name):
        return re.sub(r"주식회사|㈜|\(주\)", "", "".join(str(name or "").split()))

    legal_name = corporate_name(business)
    similar = sum(corporate_name(detail.get("sellingDealer")) == legal_name for detail in direct)
    ready = {row["publicId"] for row in catalog["listings"] if row["seller"].get("trade") == "직접매도"}
    return {
        "source_direct": len(direct), "matching_business": matching,
        "corporate_name_variants": similar - matching, "reviewed_and_complete": len(ready),
        "eligible_direct": len(ready & published), "eligible_brokered": len(published - ready),
    }


def dealer_source_counts(vehicles, business):
    """A mirror may advertise the site's stock as brokered. Count it for review only."""
    totals = {}
    name = "".join(business.split())
    for vehicle in vehicles.values():
        if vehicle.get("isActive") is not True:
            continue
        detail = vehicle.get("detail") or {}
        source = listing_source(vehicle) if detail.get("sourceKey") else None
        row = totals.setdefault(source or "unattributed", {
            "active": 0, "direct": 0, "own_direct": 0, "own_brokered": 0, "name_variants": 0,
            "collected_own": 0,
        })
        row["active"] += 1
        dealer = "".join(str(detail.get("sellingDealer") or "").split())
        matches = bool(name) and dealer == name
        if detail.get("ownDealer") and listing_trade(vehicle, business):
            row["collected_own"] += 1
        if detail.get("tradeType") == "직접매도":
            row["direct"] += 1
            row["own_direct"] += int(matches)
        elif detail.get("tradeType") == "매매알선":
            row["own_brokered"] += int(matches)
        if name and not matches and re.sub(r"주식회사|㈜|\(주\)", "", dealer) == name:
            row["name_variants"] += 1
    return dict(sorted(totals.items()))


def main(argv=None, *, load_inventory=scan_live_inventory):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--region", default="ap-northeast-2")
    parser.add_argument("--cars-table", default="bcar-prod-cars")
    parser.add_argument("--reference-table", default="bcar-prod-asset-references")
    parser.add_argument("--r2-secret", default="bcar-prod-asset-r2")
    parser.add_argument("--dry-run", action="store_true", help="Render and count eligible listings without writing to storage")
    options = parser.parse_args(argv)
    _, _, client, bucket = connect_storage(
        options.region, options.cars_table, options.reference_table, options.r2_secret, for_writes=not options.dry_run,
    )
    publish_inventory(options, client, bucket, after_switch=notify_changes, load_inventory=load_inventory)


def publish_inventory(options, client, bucket, *, after_switch=None, load_inventory=scan_live_inventory):
    dry_run = getattr(options, "dry_run", False)
    approvals, groups, revision, business, sellers = read_approvals(client, bucket)
    requested = os.environ.get("GEO_APPROVAL_REVISION")
    if requested and requested != revision:
        print("A newer approval request superseded this build.")
        return

    previous = current_release(client, bucket, prefix=PREFIX)
    # The dashboard reads progress only while this approval is still pending.
    pending_approval = revision and revision != (previous.pointer or {}).get("approvalRevision")

    def progress(stage, **fields):
        if dry_run or not pending_approval:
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

    def read_object(key):
        return retry_connection(lambda: reader(key))

    group_members = approved_group_members(groups, read_object)

    def check_approvals():
        _, current_groups, current, _, _ = read_approvals(client, bucket)
        if current != revision or current_groups != groups:
            raise ValueError("Public approvals changed during this build. Run it again with the current manifest.")

    with tempfile.TemporaryDirectory(prefix="bcar-geo-public-") as directory:
        root = Path(directory)
        assets = root / "assets"
        assets.mkdir(mode=0o700)
        inventory = (
            load_inventory(options.cars_table, options.reference_table, options.region)
            if approvals or group_members else ({}, {}, {}, {})
        )
        preview = current_release(client, bucket)
        cached = released_json(client, bucket, preview, REPORT_CACHE)
        salt = id_key(client, bucket, read_only=dry_run)
        catalog = prepare_catalog(
            inventory, approvals, read_object, assets, salt, group_members,
            preview=preview, cached=cached, sellers=sellers, business=business,
        )
        pending = review_options(inventory[0], catalog["listings"], lambda v: public_listing_id(v, salt),
                                 read_pending(client, bucket, previous, PREFIX))
        prior_input = released_json(client, bucket, previous, RELEASE_INPUT, prefix=PREFIX)
        catalog["listingNumbers"] = listing_numbers(
            client, bucket, previous, (row["publicId"] for row in catalog["listings"]), prior_input,
        )
        registry = json_bytes(catalog["listingNumbers"])
        # Pin only the viewer hashes selected above. Never follow a moving preview pointer at request time.
        report_routes = {
            path: preview.routes[path]
            for public_id in catalog["reusedInspectionViews"]
            for path in [f"reports/{public_id}/index.html"]
        }
        apply_discovery_prices(client, bucket, catalog)
        rendered_input = release_input(catalog, report_routes, {"cardProfile": CARD_DIR})
        rendered_input["listingNumbers"] = digest(registry)
        rendered_input["optionReview"] = digest(json_bytes(pending))
        if not dry_run and rendered_input == prior_input:
            count = previous.pointer.get("listingCount")
            if revision and previous.pointer.get("approvalRevision") != revision:
                # The current files already match, including when a decision
                # was saved again or all the approved vehicles became inactive.
                ids = released_json(client, bucket, previous, "_geo-listings.json", prefix=PREFIX)
                count = len(ids)
                pointer = dict(previous.pointer, approvalRevision=revision, listingCount=count)
                switch_release(client, bucket, PREFIX, previous, pointer, check_approvals)
            print(f"ChaKey Catch release is current at {count} approved listings.")
            return
        progress("rendering", count=len(catalog["listings"]))
        # Dry runs always validate a complete, freshly rendered inventory.
        if not dry_run:
            details = prepare_details(client, bucket, catalog, previous, preview, prefix=PREFIX)
            catalog = dict(catalog, reusedDetails=sorted(details.hits))
        stage_reused_reports(catalog, preview, reader, assets)
        source = root / "catalog.json"
        source.write_bytes(json_bytes(catalog))
        output = root / "site"
        arguments = f'--public-r2 "{source}" "{assets}" "{output}"'
        subprocess.run(["./gradlew", "--no-daemon", ":geo-publisher:run", f"--args={arguments}"], check=True)
        published = set(json.loads((output / "_geo-listings.json").read_bytes()))
        listing_count = len(published)
        # Reused report pages bypass the renderer. Only keep routes for cars that
        # survived the same publication checks as fresh detail pages.
        expected_viewers = {f"reports/{public_id}/index.html" for public_id in published}
        report_routes = {key: value for key, value in report_routes.items() if key in expected_viewers}
        viewers = set(report_routes) | {file.relative_to(output).as_posix() for file in (output / "reports").glob("*/index.html")}
        if viewers != expected_viewers:
            raise ValueError("Every public listing must have exactly one verified ZIP viewer")
        reports = len(viewers)
        # A hit pins the exact previously checked HTML and all its verification inputs.
        verify_inspection_history(catalog["listings"], published.difference(catalog.get("reusedDetails", ())), output)
        verify_public_options(output, catalog["listings"], published, catalog.get("reusedDetails", ()))
        print("GEO home inventory:", direct_sale_counts(inventory[0], catalog, published), flush=True)
        if dry_run:
            check_approvals()
            print("GEO dealer sources:", dealer_source_counts(inventory[0], catalog["site"]["business"]["name"]))
            before = (previous.pointer or {}).get("listingCount", 0)
            print(f"Dry run: {before} current, {listing_count} eligible, {reports} ZIP viewers. No changes published.")
            return listing_count
        restored, detail_index = details.finish(client, bucket, output, published)
        covers = approved_covers(catalog["listings"], published)
        hot_paths = prepare_home(output, covers, read_object, client, bucket)
        progress("publishing", count=listing_count)
        (output / NUMBER_FILE).write_bytes(registry)
        (output / RELEASE_INPUT).write_bytes(json_bytes(rendered_input))
        photo_routes = {
            f"photos/{photo['file']}": photo["file"].split(".", 1)[0]
            for listing in catalog["listings"] if listing["publicId"] in published for photo in listing["photos"]
        }
        with ThreadPoolExecutor(max_workers=40) as pool:
            thumbnails = card_routes(client, bucket, PREFIX, previous, covers, read_object, pool)
            publish(
                client, bucket, output, prefix=PREFIX, previous=previous,
                reused_paths=restored, detail_index=detail_index,
                option_review_index=save_pending(client, bucket, PREFIX, pending),
                photo_routes=photo_routes, report_routes=report_routes, before_switch=check_approvals,
                derived_routes=thumbnails, derived_count=len(covers), hot_paths=hot_paths,
                approval_revision=revision, listing_count=listing_count,
                after_switch=after_switch if ORIGIN == CUSTOMER_ORIGIN else None,
                progress=lambda done, total: progress("publishing", count=listing_count, done=done, total=total),
            )
    print(f"ChaKey Catch release has {listing_count} approved listings and {reports} ZIP viewers ({len(report_routes)} reused).")


if __name__ == "__main__":
    main()
