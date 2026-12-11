"""Verify the deployed private GEO release serves only paired report ZIPs."""

from concurrent.futures import ThreadPoolExecutor
import hashlib
import hmac
import json
import re

from geo_attach_inspection_archives import REPORT, SNAPSHOT, connect_storage, matching_references
from geo_preview_release import ID_KEY, POINTER, PREFIX, read_body
from geo_refresh_preview import eligible_rows

region = "ap-northeast-2"
cars, references, s3, bucket = connect_storage(region, "bcar-prod-cars", "bcar-prod-asset-references", "bcar-prod-asset-r2")
pointer = json.loads(read_body(s3.get_object(Bucket=bucket, Key=POINTER)))
assert pointer["version"] == 1


def get(key):
    return read_body(s3.get_object(Bucket=bucket, Key=f"{PREFIX}/objects/{key}"))


with ThreadPoolExecutor(max_workers=24) as pool:
    routes = {path: key for data in pool.map(get, pointer["routes"].values()) for path, key in json.loads(data).items()}
    reports = json.loads(get(routes["_geo-report-views.json"]))
    listing_paths = {match[1]: path for path in routes if (match := re.fullmatch(r"cars/(v[0-9a-f]{21})/index\.html", path))}
    viewer_paths = {match[1]: path for path in routes if (match := re.fullmatch(r"reports/(v[0-9a-f]{21})/index\.html", path))}
    assert set(viewer_paths) == set(reports) <= set(listing_paths)
    assert all(row["archive"]["snapshot"]["contentType"] == "application/zip" for row in reports.values())
    assert len(viewer_paths) < len(listing_paths)
    archived_id = next(iter(viewer_paths))
    without_zip_ids = sorted(set(listing_paths) - set(viewer_paths))
    salt = read_body(s3.get_object(Bucket=bucket, Key=ID_KEY))
    html_only_id = None
    for vehicle in eligible_rows(cars, ()):
        plate, listing_number = vehicle["carNumber"], vehicle["detailPageNum"]
        identity = f"{plate}\0{listing_number}".encode()
        public_id = "v" + hmac.new(salt, identity, hashlib.sha256).hexdigest()[:21]
        if public_id not in listing_paths or public_id in viewer_paths:
            continue
        source = vehicle["detail"].get("carCheckSrc")
        if not source:
            continue
        records = list(matching_references(references, f"thebestcar:{listing_number}", plate, source))
        if any(r["type"] == REPORT and r["contentType"] in ("text/html", "application/xhtml+xml") for r in records) and not any(r["type"] == SNAPSHOT for r in records):
            html_only_id = public_id
            break
    assert html_only_id is not None
    ids = list(dict.fromkeys([html_only_id, without_zip_ids[0], without_zip_ids[len(without_zip_ids) // 2], without_zip_ids[-1]]))
    for page in pool.map(get, [routes[listing_paths[id]] for id in ids]):
        assert b'id="inspection-report"' not in page
        assert b'#inspection-report' not in page
        assert b'/reports/' not in page
        assert "기록부 크게 보기".encode() not in page
    with_zip, viewer = pool.map(get, [routes[listing_paths[archived_id]], routes[viewer_paths[archived_id]]])
    assert b'<iframe class="inspection-viewer"' in with_zip
    assert "기록부 크게 보기".encode() in with_zip
    assert b'<iframe ' in viewer and b'srcdoc=' in viewer
    print("GEO_LIVE_MENU " + json.dumps({
        "listings": len(listing_paths), "report_zips": len(viewer_paths), "checked_without_zip": len(ids),
        "html_only_checked": True, "archive_link_checked": True,
    }))
