# /// script
# requires-python = ">=3.11"
# dependencies = ["beautifulsoup4", "boto3", "google-auth", "requests"]
# ///
"""Inspect the exact pilot listing and its public gallery markup."""

import json
import re
from urllib.parse import parse_qs, urljoin, urlsplit

import requests
from bs4 import BeautifulSoup

from bcar_admin import BROWSER_UA, SITE_SHEET, USER_SHEET, app_sheet, sheets_call

PLATE = "45가6861"
ACCOUNT = "bestcar010"


def safe_url(origin, value):
    if not value:
        return None
    url = urlsplit(urljoin(origin, value))
    if url.scheme != "https" or url.hostname != urlsplit(origin).hostname or url.username or url.password:
        return None
    return url.geturl()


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
    for image in html.find_all("img"):
        src = image.get("data-src") or image.get("src")
        if not src or src.startswith("data:"):
            continue
        location = urlsplit(urljoin(reply.url, src))
        parents = [" ".join(p.get("class", [])) for p in list(image.parents)[:3]]
        if location.hostname and re.search(r"car|photo|image|gallery|slide", " ".join(parents), re.I):
            photos.append({"host": location.hostname, "path": location.path, "markup": parents})
    return {"public_path": parts.path, "listing_id": listing, "status": reply.status_code, "images": photos[:34]}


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
    found = []
    for row in root.select(":scope > table tr"):
        photo = row.select_one("td.photo > a")
        plate = photo.select_one("span") if photo else None
        if plate is not None:
            found.append((plate.get_text(strip=True), photo, row))
    selected = next(((number, link, row) for number, link, row in found if number == PLATE), None)
    example = selected or (found[0] if found else None)
    output = {"target_found": selected is not None}
    if example:
        number, link, row = example
        paid = row.select_one("td.align-c > input[type=checkbox]")
        output["paid"] = paid.get("data-payment-yn") if paid else None
        output.update(show_public_gallery(session, manage, link.get("href")))
        action = link.get("onclick", "")
        output["photo_handler"] = re.match(r"\s*([a-zA-Z0-9_]+)\s*\(", action).group(1) if re.match(r"\s*([a-zA-Z0-9_]+)\s*\(", action) else None
    print(json.dumps(output, ensure_ascii=False), flush=True)
