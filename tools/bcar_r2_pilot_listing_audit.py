# /// script
# requires-python = ">=3.11"
# dependencies = ["beautifulsoup4", "boto3", "google-auth", "pillow", "requests"]
# ///
"""Inspect the exact pilot listing and its public gallery markup."""

import hashlib
import io
import json
import os
import re
import shutil
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import parse_qs, urljoin, urlsplit

import boto3
import requests
from bs4 import BeautifulSoup
from botocore.config import Config
from PIL import Image, ImageOps
from playwright.sync_api import sync_playwright

from bcar_admin import BROWSER_UA, REGION, SITE_SHEET, USER_SHEET, app_sheet, ddb, sheets_call

ACCOUNT = "bestcar010"
AUDIT = os.environ.get("BCAR_AUDIT_VEHICLE", "45가6861|77011665")
PLATE, _, SOURCE_LISTING_ID = AUDIT.partition("|")
if AUDIT != "find" and (not re.fullmatch(r"[0-9]{2,3}[가-힣][0-9]{4}", PLATE) or not SOURCE_LISTING_ID.isdecimal()):
    raise ValueError("Enter the exact vehicle number and source listing number")
SOURCE_LISTING = f"thebestcar:{SOURCE_LISTING_ID}"


def safe_url(origin, value):
    if not value:
        return None
    url = urlsplit(urljoin(origin, value))
    if url.scheme != "https" or url.hostname != urlsplit(origin).hostname or url.username or url.password:
        return None
    return url.geturl()


def body_from_public_url(url):
    response = requests.get(url, timeout=15, allow_redirects=False)
    if response.status_code != 200:
        raise ValueError(f"Photo returned HTTP {response.status_code}")
    return response.content


def pixels(body):
    with Image.open(io.BytesIO(body)) as image:
        normalized = ImageOps.exif_transpose(image).convert("RGB").resize((48, 48), Image.Resampling.BILINEAR)
        return normalized.crop((3, 3, 45, 45)).tobytes()


def originals():
    source = ddb().get_item(
        TableName="bcar-prod-asset-references",
        Key={"listingId": {"S": f"asset-current:{SOURCE_LISTING}"},
             "referenceId": {"S": hashlib.sha256(PLATE.encode()).hexdigest()}},
        ConsistentRead=True,
    )["Item"]["versionsByOrder"]["M"]
    order = [source[str(i)]["S"] for i in range(16)]
    secret = boto3.client("secretsmanager", region_name=REGION).get_secret_value(SecretId="bcar-prod-upload-r2")
    config = json.loads(secret["SecretString"])
    client = boto3.client("s3", region_name="auto", endpoint_url=config["upload.image-shadow.r2.endpoint"],
                          aws_access_key_id=config["upload.image-shadow.r2.access-key-id"],
                          aws_secret_access_key=config["upload.image-shadow.r2.secret-access-key"],
                          config=Config(s3={"addressing_style": "path"}))
    bucket = config["upload.image-shadow.r2.bucket"]

    def load(sha):
        data = client.get_object(Bucket=bucket, Key=f"assets/sha256/{sha[:2]}/{sha}")["Body"].read()
        if hashlib.sha256(data).hexdigest() != sha:
            raise ValueError("R2 photo bytes differ from their reference")
        return data

    with ThreadPoolExecutor(max_workers=4) as pool:
        return list(pool.map(load, order))


def show_public_gallery(session, manage, link):
    url = safe_url(manage, link)
    if url is None:
        return {"public_link": None}
    parts = urlsplit(url)
    args = parse_qs(parts.query)
    listing = {k: v[0] for k, v in args.items() if k in ("car_idx", "idx", "id") and v[0].isdigit()}
    reply = session.get(url, timeout=15)
    html = BeautifulSoup(reply.text, "html.parser")
    photos = []
    for image in html.select(".swipe-list.photo_list img"):
        src = image.get("data-src") or image.get("src")
        location = urlsplit(urljoin(reply.url, src or ""))
        if location.scheme == "https" and location.hostname == "file.kcrwork.com" and location.path.startswith("/car/f/"):
            photos.append(location.geturl())
    result = {"public_url": f"https://{parts.hostname}{parts.path}", "listing_id": listing, "status": reply.status_code,
              "published_photo_count": len(photos)}
    if len(photos) != 16:
        return result

    archived = originals()
    comparable = [pixels(body) for body in archived]
    with ThreadPoolExecutor(max_workers=4) as pool:
        published = list(pool.map(body_from_public_url, photos))
    exact = sum(before == after for before, after in zip(archived, published))
    comparisons = []
    for body in published:
        thumb = pixels(body)
        ranked = sorted((sum(abs(x - y) for x, y in zip(thumb, source)) / len(thumb), i + 1)
                        for i, source in enumerate(comparable))
        comparisons.append((ranked[0][1], ranked[0][0], ranked[1][0] - ranked[0][0]))
    result.update({"identical_files": exact, "published_order": [x[0] for x in comparisons],
                   "maximum_average_pixel_difference": round(max(x[1] for x in comparisons), 2),
                   "minimum_margin_to_other_source_photos": round(min(x[2] for x in comparisons), 2)})
    return result


def inspect_submission(session, manage):
    registration = urljoin(manage, "/my/car_post/new?car_idx=&state=0")
    response = session.get(registration, timeout=15)
    response.raise_for_status()
    html = BeautifulSoup(response.text, "html.parser")
    form = html.select_one("#post-form")
    if not form:
        return {"registration_path": urlsplit(response.url).path, "form": False}
    submit = form.select_one("input[type=submit]")
    area = form.select_one("#areaid-select")
    area_inputs = [{"name": item.get("name"), "type": item.get("type"), "empty": not item.get("value"),
                    "numeric": item.get("value") if (item.get("value") or "").isdigit() else None}
                   for item in form.select('[name^="areaid"]')]
    documents = [tag.string or "" for tag in html.find_all("script") if not tag.get("src")]
    paths = []
    for tag in html.select("script[src]"):
        source = urlsplit(urljoin(response.url, tag["src"]))
        if source.scheme == "https" and source.hostname in (urlsplit(manage).hostname, "file.kcrwork.com", "js.kcrwork.com"):
            paths.append(source.path)
            asset = session.get(source.geturl(), timeout=12)
            if asset.status_code == 200 and len(asset.content) < 2_000_000:
                documents.append(asset.text)

    prompts = []
    for document in documents:
        for match in re.finditer(r'\b(confirm|alert)\s*\(\s*(["\'])(.{1,160}?)\2', document):
            operation, _, message = match.groups()
            if re.search(r"등록|결제|포인트|유료|무료", message) and not re.search(r"[<>@]|[0-9]{5,}", message):
                pair = [operation, message]
                if pair not in prompts:
                    prompts.append(pair)
    return {"registration_path": urlsplit(response.url).path, "form": True,
            "method": form.get("method"), "action": urlsplit(form.get("action", "")).path,
            "button_label": submit.get("value") if submit else None, "scripts": paths[:50], "prompts": prompts[:24],
            "payment_fields": {name: [tag.get("value") for tag in form.select(f'[name="{name}"]') if (tag.get("value") or "").isdigit()]
                               for name in ("price", "price_total", "price_point", "after_payment")},
            "prefilled_fields": {name: any(bool(tag.get("value")) or bool(tag.select_one("option[selected][value]:not([value=''])"))
                                            for tag in form.select(f'[name="{name}"]'))
                                 for name in ("areaid_proxy", "dealership_name", "user_name", "phone1", "phone2")},
            "area": {"inputs": area_inputs, "init_attributes": {key: value for key, value in area.attrs.items()
                                                                  if key in ("data-areaid", "data-areaid2", "data-extended-area")}}
                     if area else None,
            "helper_scripts": [paths[i] for i, document in enumerate(documents[1:])
                               if i < len(paths) and re.search(r'FormSubmit\s*[:=]|UploadProvider\s*[:=]', document)]}


def inspect_browser_validation(session, manage):
    chrome = shutil.which("google-chrome") or shutil.which("chromium")
    if not chrome:
        return {"chrome_available": False}
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=chrome, args=["--no-sandbox"])
        context = browser.new_context()
        context.add_cookies([{"name": cookie.name, "value": cookie.value, "domain": cookie.domain,
                              "path": cookie.path, "secure": cookie.secure} for cookie in session.cookies])
        page = context.new_page()
        page.route("**/*", lambda route: route.continue_() if route.request.method in ("GET", "HEAD") else route.abort())
        response = page.goto(urljoin(manage, "/my/car_post/new?car_idx=&state=0"), wait_until="load", timeout=30000)
        if not page.locator("#post-form").count():
            return {"status": response.status, "form": False, "path": urlsplit(page.url).path}
        return page.locator("#post-form").evaluate("""form => {
            const locate = name => form.querySelector(`[name=${name}]`);
            const validator = jQuery(form).validate();
            validator.form();
            return {
                ignored: validator.settings.ignore,
                invalid: validator.errorList.map(error => error.element.name),
                area: ['areaid', 'areaid2', 'areaid_proxy'].map(name => {
                    const input = locate(name);
                    return input ? [name, !input.value, jQuery(input).is(':visible')] : [name];
                }),
                submit: [...form.querySelectorAll('input[type=submit]')].map(input => [input.value, input.disabled]),
                presetAreaMatches: !!locate('areaid')?.value && document.querySelector('#areaid-select')?.dataset.areaid === locate('areaid').value
            };
        }""")


def listed_vehicles(root):
    rows = []
    for row in root.select(":scope > table tr"):
        photo = row.select_one("td.photo > a")
        plate = photo.select_one("span") if photo else None
        if plate is not None:
            rows.append((plate.get_text(strip=True), photo, row))
    return rows


def find_candidates(session, manage, initial, root):
    listed = {number for number, _, _ in listed_vehicles(root)}
    count = len(root.select(":scope > div > *"))
    for page_number in range(2, count + 1):
        response = session.get(manage, params={"page": page_number}, timeout=15)
        response.raise_for_status()
        page = BeautifulSoup(response.text, "html.parser").select_one("#_carManagement")
        if page is None:
            raise ValueError("The vehicle management page was not available")
        listed.update(number for number, _, _ in listed_vehicles(page))

    database = ddb()
    query = {"TableName": "bcar-prod-cars", "IndexName": "assignedUserId-index",
             "KeyConditionExpression": "assignedUserId = :account", "ExpressionAttributeValues": {":account": {"S": ACCOUNT}},
             "ProjectionExpression": "carNumber,detailPageNum,isActive,paid,uploadStatus,uploadAttempts,detail.modelYear,detail.images"}
    cars = database.query(**query)
    items = cars["Items"]
    while cars.get("LastEvaluatedKey"):
        cars = database.query(**query, ExclusiveStartKey=cars["LastEvaluatedKey"])
        items.extend(cars["Items"])
    absent = []
    for row in items:
        plate = row["carNumber"]["S"]
        if plate in listed or not row.get("isActive", {}).get("BOOL") or row.get("paid", {}).get("BOOL"):
            continue
        detail = row.get("detail", {}).get("M", {})
        year = detail.get("modelYear", {}).get("S", "")
        image_urls = [image["S"] for image in detail.get("images", {}).get("L", [])]
        listing = row["detailPageNum"]["S"]
        archive = database.get_item(TableName="bcar-prod-asset-references", ConsistentRead=True,
                                    Key={"listingId": {"S": f"asset-current:thebestcar:{listing}"},
                                         "referenceId": {"S": hashlib.sha256(plate.encode()).hexdigest()}}).get("Item", {})
        fingerprint = hashlib.sha256("".join(f"{len(url)}:{url}" for url in image_urls).encode()).hexdigest()
        first_sixteen = all(str(i) in archive.get("versionsByOrder", {}).get("M", {}) for i in range(16))
        absent.append({"plate": plate, "listing": listing, "year": year, "status": row["uploadStatus"]["S"],
                       "attempts": int(row.get("uploadAttempts", {}).get("N", 0)), "photo_count": len(image_urls),
                       "full_archive": first_sixteen and fingerprint == archive.get("photoListHash", {}).get("S")})
    print(json.dumps({"listed": len(listed), "assigned": len(items), "absent": absent}, ensure_ascii=False), flush=True)


token, sheet = app_sheet("prod")
sites = dict(sheets_call("get", token, sheet, f"{SITE_SHEET}!A2:B").get("values", []))
rows = sheets_call("get", token, sheet, f"{USER_SHEET}!A2:D").get("values", [])
account, password, site = next(row[:3] for row in rows if len(row) >= 3 and row[0] == ACCOUNT)
base = sites[site]
login = f"https://ssl.{base}/membership/login"
manage = f"https://car.{base}/my/car"
with requests.Session() as session:
    session.headers["User-Agent"] = BROWSER_UA
    first = session.get(login, params={"url": manage}, timeout=20)
    first.raise_for_status()
    signin = session.post(login, data={"id": account, "passwd": password}, allow_redirects=False, timeout=20)
    signin.raise_for_status()
    listing_page = session.get(manage, timeout=20)
    listing_page.raise_for_status()
    root = BeautifulSoup(listing_page.text, "html.parser").select_one("#_carManagement")
    if not root:
        raise ValueError("The vehicle management list was not available")
    if AUDIT == "find":
        find_candidates(session, manage, listing_page, root)
        raise SystemExit(0)
    found = listed_vehicles(root)
    selected = next(((number, link, row) for number, link, row in found if number == PLATE), None)
    output = {"target_vehicle": PLATE, "source_listing_id": SOURCE_LISTING_ID, "target_found": selected is not None}
    balance = re.search(r"포인트 ([\d,]+) P", BeautifulSoup(listing_page.text, "html.parser").get_text(" ", strip=True))
    output["points"] = int(balance[1].replace(",", "")) if balance else None
    if selected:
        _, link, row = selected
        paid = row.select_one("td.align-c > input[type=checkbox]")
        output["paid"] = paid.get("data-payment-yn") if paid else None
        output.update(show_public_gallery(session, manage, link.get("href")))
    else:
        output["registration"] = inspect_submission(session, manage)
        output["browser_validation"] = inspect_browser_validation(session, manage)
    print(json.dumps(output, ensure_ascii=False), flush=True)
