"""Verify the deployed private GEO release serves only paired report ZIPs."""

from concurrent.futures import ThreadPoolExecutor
import json
import re

from geo_attach_inspection_archives import connect_storage
from geo_preview_release import POINTER, PREFIX, read_body

region = "ap-northeast-2"
_, _, s3, bucket = connect_storage(region, "bcar-prod-cars", "bcar-prod-asset-references", "bcar-prod-asset-r2")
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
    no_record_id = next(id for id in listing_paths if id not in viewer_paths)
    with_zip, without_zip, viewer = pool.map(get, [routes[listing_paths[archived_id]], routes[listing_paths[no_record_id]], routes[viewer_paths[archived_id]]])
    assert b'<iframe class="inspection-viewer"' in with_zip
    assert b'id="inspection-report"' not in without_zip
    assert b'<iframe ' in viewer and b'srcdoc=' in viewer
    print("GEO_LIVE " + json.dumps({"listings": len(listing_paths), "report_zips": len(viewer_paths), "listings_without_reports": len(listing_paths)-len(viewer_paths)}))
