"""Show the same issued report with and without its viewing bundle in private GEO."""

from copy import deepcopy
from html import escape
import hashlib
import hmac
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from bs4 import BeautifulSoup

from geo_attach_inspection_archives import attach_archives, connect_storage, object_reader
from geo_preview_release import ID_KEY, POINTER, PREFIX, digest, immutable, json_bytes, read_body
from geo_refresh_preview import ORIGIN, attached_photos, eligible_rows, latest_vehicle, listing_for

ROUTE = "reports/compare"
CONTENT_TYPE = "text/html; charset=utf-8"


def current_release(s3, bucket):
    response = s3.get_object(Bucket=bucket, Key=POINTER)
    pointer = json.loads(read_body(response))
    if pointer.get("version") != 1:
        raise ValueError("Unexpected GEO release version")
    return pointer, response["ETag"]


def route_index(s3, bucket, pointer, partition):
    key = pointer["routes"].get(partition)
    if key is None:
        return {}
    response = s3.get_object(Bucket=bucket, Key=f"{PREFIX}/objects/{key}")
    return json.loads(read_body(response))


def comparison_listing(cars, references, s3, bucket, assets):
    pointer, _ = current_release(s3, bucket)
    salt = read_body(s3.get_object(Bucket=bucket, Key=ID_KEY))
    if len(salt) != 32:
        raise ValueError("Invalid GEO listing key")
    indexes = {}

    def is_published(path):
        partition = digest(path.encode())[:2]
        if partition not in indexes:
            indexes[partition] = route_index(s3, bucket, pointer, partition)
        return path in indexes[partition]

    for vehicle in eligible_rows(cars, ()):
        if not vehicle["detail"].get("carCheckSrc"):
            continue
        identity = f'{vehicle["carNumber"]}\0{vehicle["detailPageNum"]}'.encode()
        public_id = "v" + hmac.new(salt, identity, hashlib.sha256).hexdigest()[:21]
        if not all(is_published(f"{section}/{public_id}/index.html") for section in ("cars", "reports")):
            continue
        photos = attached_photos(vehicle, references)
        latest = latest_vehicle(cars, vehicle)
        listing = listing_for(latest, photos, salt) if latest else None
        if not listing or not attach_archives({"listings": [listing]}, cars, references, object_reader(s3, bucket), assets):
            continue
        bundle = listing["inspectionArchive"].get("snapshot")
        if bundle:
            with ZipFile(assets / bundle["file"]) as capture:
                view = BeautifulSoup(capture.read("view.html"), "html.parser")
            frame = view.select_one("iframe[sandbox][srcdoc]")
            if frame and BeautifulSoup(frame["srcdoc"], "html.parser").select_one('img[src^="data:image/"]'):
                return listing, latest
    raise RuntimeError("No currently published listing has a verified HTML report and ZIP")


def render_pair(listing, assets, work):
    original = deepcopy(listing)
    original["publicId"] = "reportoriginal"
    original["inspectionArchive"].pop("snapshot")
    paired = dict(listing, publicId="reportbundle")
    catalog = work / "sample.json"
    catalog.write_text(json.dumps({"site": {"baseUrl": ORIGIN}, "listings": [original, paired]}, ensure_ascii=False))
    site = work / "site"
    subprocess.run(
        ["./gradlew", "--no-daemon", ":geo-publisher:run", f'--args=--private-r2 "{catalog}" "{assets}" "{site}"'],
        check=True,
    )
    left = (site / "reports/reportoriginal/index.html").read_bytes()
    right = (site / "reports/reportbundle/index.html").read_bytes()
    original_page = BeautifulSoup(left, "html.parser")
    bundle_page = BeautifulSoup(right, "html.parser")
    frame = bundle_page.select_one("iframe[sandbox][srcdoc]")
    if original_page.select("img, script, iframe") or not frame:
        raise ValueError("GEO did not render the two report modes")
    document = BeautifulSoup(frame["srcdoc"], "html.parser")
    pictures = document.select('img[src^="data:image/"]')
    if not pictures:
        raise ValueError("The selected ZIP has no embedded pictures to compare")
    print(f"Verified the same archived report in both GEO viewers. The ZIP has {len(pictures)} embedded images.", flush=True)
    return left, right


def publish_comparison(s3, bucket, cars, vehicle, listing, pages):
    pointer, etag = current_release(s3, bucket)
    live_path = f'cars/{listing["publicId"]}/index.html'
    if live_path not in route_index(s3, bucket, pointer, digest(live_path.encode())[:2]):
        raise RuntimeError("The comparison vehicle is no longer on private GEO")
    latest = latest_vehicle(cars, vehicle)
    if not latest or latest["detail"].get("carCheckSrc") != vehicle["detail"].get("carCheckSrc"):
        raise RuntimeError("The comparison vehicle or report changed")

    # Update only the three comparison paths within the authenticated inventory.
    changed = {}
    for name, page in pages.items():
        path = f"{ROUTE}/{name}"
        partition = digest(path.encode())[:2]
        if partition not in changed:
            changed[partition] = route_index(s3, bucket, pointer, partition)
        changed[partition][path] = immutable(s3, bucket, page, CONTENT_TYPE)
    for partition, entries in changed.items():
        pointer["routes"][partition] = immutable(s3, bucket, json_bytes(entries), "application/json")
    s3.put_object(
        Bucket=bucket, Key=POINTER, Body=json_bytes(pointer),
        ContentType="application/json", CacheControl="no-store", IfMatch=etag,
    )

    current, _ = current_release(s3, bucket)
    for name, page in pages.items():
        path = f"{ROUTE}/{name}"
        expected = digest(CONTENT_TYPE.encode() + b"\0" + page)
        indexed = route_index(s3, bucket, current, digest(path.encode())[:2])
        if indexed.get(path) != expected:
            raise RuntimeError("Comparison route is missing from the current GEO release")
        response = s3.head_object(Bucket=bucket, Key=f"{PREFIX}/objects/{expected}")
        if response["ContentLength"] != len(page):
            raise RuntimeError("Comparison viewer bytes do not match")
    print(f"Verified {ORIGIN}{ROUTE}/", flush=True)


def main():
    cars, refs, s3, bucket = connect_storage(
        "ap-northeast-2", "bcar-prod-cars", "bcar-prod-asset-references", "bcar-prod-asset-r2", for_writes=True,
    )
    with TemporaryDirectory(prefix="geo-inspection-compare-") as directory:
        work = Path(directory)
        assets = work / "assets"
        assets.mkdir(mode=0o700)
        listing, vehicle = comparison_listing(cars, refs, s3, bucket, assets)
        original, bundle = render_pair(listing, assets, work)
        template = Path(__file__).with_name("geo_compare_inspection.html").read_text()
        title = escape(f'{listing["manufacturer"]} {listing["model"]}')
        landing = template.replace("{{vehicle}}", title).replace("{{id}}", listing["publicId"])
        publish_comparison(s3, bucket, cars, vehicle, listing, {
            "index.html": landing.encode(), "original.html": original, "zip.html": bundle,
        })


if __name__ == "__main__":
    main()
