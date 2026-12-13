"""Read sanitized archive resource and retry counts; emit no source addresses or identifiers."""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from html import unescape
from itertools import islice
import json
import re
from urllib.parse import urljoin, urlsplit

import boto3
from boto3.dynamodb.conditions import Key
from bs4 import BeautifulSoup
from botocore.exceptions import ClientError

from geo_attach_inspection_archives import REPORT, SNAPSHOT, connect_storage, matching_references, object_reader, read_verified
from geo_refresh_preview import attached_photos, eligible_rows, read_pages

REGION = "ap-northeast-2"
REPORT_HOST = "ck.carmodoo.com"
KNOWN_HOSTS = {REPORT_HOST, "image.carmodoo.com", "www.carmodoo.com", "carmodoo.com", "static.carmodoo.com"}
cars, refs, s3, bucket = connect_storage(REGION, "bcar-prod-cars", "bcar-prod-asset-references", "bcar-prod-asset-r2")
read_data = object_reader(s3, bucket)


def pattern(kind, ref):
    value = unescape(ref.strip().strip("'\""))
    if not value:
        return f"{kind}:empty"
    if value.startswith("data:"):
        media = value[5:].split(";", 1)[0].split(",", 1)[0].lower()
        return f"{kind}:data_{media.replace('/', '_') if media in {'image/png','image/jpeg','image/gif','image/webp','image/svg+xml'} else 'other'}"
    if value.startswith(("#", "javascript:")):
        return f"{kind}:fragment_or_script"
    try:
        url = urlsplit(urljoin("https://ck.carmodoo.com/carCheck/carmodooPrint.do", value))
    except ValueError:
        return f"{kind}:parse_error"
    host = url.hostname if url.hostname in KNOWN_HOSTS else "other_host"
    auth = any(c.isspace() for c in url.netloc)
    path = url.path
    suffix = path.rsplit(".", 1)[-1].lower()
    if suffix not in {"jpg", "jpeg", "png", "gif", "webp", "js", "css", "svg", "do", "woff", "woff2", "ttf"}:
        suffix = "no_known_extension"
    area = next((name for prefix, name in (
        ("/images/check/", "inspection_icons"), ("/images/", "images"), ("/data/__check/", "data_check"),
        ("/js/", "js"), ("/css/", "css"), ("/data/", "other_data"), ("/carCheck/", "carCheck"),
    ) if path.startswith(prefix)), "other_path")
    syntax = "clean"
    if re.search(r"[\r\n\t]", value):
        syntax = "linebreak"
    elif " " in value:
        syntax = "space"
    elif "\\" in value:
        syntax = "backslash"
    elif re.search(r"%(?![0-9a-fA-F]{2})|[<>\"{}|^\x60]", value):
        syntax = "invalid_character"
    if auth:
        syntax = "authority_space"
    return f"{kind}:{url.scheme}:{host}:{area}:{suffix}:{syntax}"


CSS_URL = re.compile(r"url\(([^)]*)\)", re.I)
def audit_report(vehicle):
    link = vehicle["detail"].get("carCheckSrc") or ""
    if not link.startswith("https://ck.carmodoo.com/carCheck/carmodooPrint.do?"):
        return None
    rows = list(matching_references(refs, "thebestcar:" + vehicle["detailPageNum"], vehicle["carNumber"], link))
    if any(row["type"] == SNAPSHOT for row in rows):
        return None
    original = next((x for x in sorted(rows, key=lambda r: r["collectedAt"], reverse=True) if x["type"] == REPORT and x["contentType"] in ("text/html","application/xhtml+xml")), None)
    if not original:
        return None
    dom = BeautifulSoup(read_verified(original, read_data), "html.parser")
    external = [(tag.name, tag.get("src", tag.get("href", ""))) for tag in dom.select("script[src], link[rel=stylesheet][href], img[src]")]
    inline_refs = [("cssurl", ref) for style in dom.select("style") for ref in CSS_URL.findall(style.get_text())]
    styles_in_attributes = [("styleattr", ref) for el in dom.select("[style]") for ref in CSS_URL.findall(el["style"])]
    return set(pattern(kind, ref) for kind, ref in external + inline_refs + styles_in_attributes)


def photos():
    rows = list(read_pages(refs.query, KeyConditionExpression=Key("listingId").eq("asset-vehicle-queue:photos:prod-asset-repair-20261211"), ConsistentRead=True))
    checks = Counter()
    for row in rows:
        plate = row.get("carNumber") or row["referenceId"]
        car = cars.get_item(Key={"carNumber":plate}, ConsistentRead=True).get("Item")
        if not car or not car.get("isActive") or not car.get("detail"):
            checks["inactive_or_missing"] += 1
            continue
        archived = {}
        for order, ref in attached_photos(car, refs):
            try:
                s3.head_object(Bucket=bucket, Key=ref["objectKey"])
                archived[order] = ref
            except ClientError as error:
                if error.response["Error"]["Code"] not in ("404", "NotFound", "NoSuchKey"):
                    raise
        urls = car["detail"].get("images", [])
        checks["active"] += 1
        checks["photo_slots"] += len(urls)
        checks["missing_slots"] += len(urls) - len(archived)
        for i, url in enumerate(urls):
            if i not in archived:
                host = "image_host" if urlsplit(url).hostname == "image.carmodoo.com" else "other_or_relative"
                checks[f"{host}:{pattern('photo', url).rsplit(':',1)[-1]}"] += 1
    print("PHOTO_RETRY_AUDIT " + json.dumps({"queue":len(rows),"checks":dict(checks)}, sort_keys=True), flush=True)


photos()
total = Counter()
sample = 0
candidates = eligible_rows(cars, ())
with ThreadPoolExecutor(max_workers=12) as pool:
    while sample < 100 and (group := list(islice(candidates, 100))):
        for case in pool.map(audit_report, group):
            if case is not None:
                sample += 1
                total.update(case)
print("ARCHIVE_RESOURCE_AUDIT " + json.dumps({"sample":sample, "patterns":total.most_common(50)}, sort_keys=True), flush=True)
