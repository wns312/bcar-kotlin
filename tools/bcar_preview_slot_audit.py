# /// script
# requires-python = ">=3.11"
# dependencies = ["beautifulsoup4", "boto3", "google-auth", "requests"]
# ///
"""Find an archived vehicle eligible for a read-only registration preview."""

import re
import time

import requests
from bs4 import BeautifulSoup

from bcar_admin import BROWSER_UA, SITE_SHEET, USER_SHEET, app_sheet, ddb, sheets_call, table

ACCOUNTS = {"arem777", "k651013", "bestcar010"}
VEHICLE_NUMBER = re.compile(r"(?:[가-힣]{2})?\d{2,3}[가-힣]\d{4}")


def free_listings(account, password, base):
    url = f"https://car.{base}/my/car"
    login = f"https://ssl.{base}/membership/login"
    with requests.Session() as session:
        session.headers["User-Agent"] = BROWSER_UA
        session.get(login, params={"url": url}, timeout=30).raise_for_status()
        session.post(login, data={"id": account, "passwd": password}, timeout=30).raise_for_status()

        page_count = 1
        page = 1
        plates = set()
        quota = None
        while page <= page_count:
            response = session.get(url, params={"page": page}, timeout=30)
            response.raise_for_status()
            soup = BeautifulSoup(response.text, "html.parser")
            management = soup.select_one("#_carManagement")
            if management is None:
                raise ValueError("Vehicle management page was unavailable")
            if page == 1:
                page_count = max(1, len(management.select(":scope > div > *")))
                match = re.search(r"제외\) ([\d,]+) 건 사용중 ([\d,]+) 건", soup.get_text(" ", strip=True))
                if match:
                    quota = tuple(int(x.replace(",", "")) for x in match.groups())

            for row in management.select(":scope > table tr"):
                plate = row.select_one("td.photo > a > span")
                if plate is not None:
                    number = plate.get_text(strip=True).replace(" ", "")
                    if VEHICLE_NUMBER.fullmatch(number):
                        plates.add(number)
            page += 1
            if page <= page_count:
                time.sleep(2)

    return sorted(plates), quota


def missing_assigned_cars(client, account, listed):
    pages = client.get_paginator("query").paginate(
        TableName=table("prod"), IndexName="assignedUserId-index",
        KeyConditionExpression="assignedUserId = :account",
        ProjectionExpression="carNumber, detailPageNum, isActive, uploadStatus, uploadAttempts, paid, detail.images",
        ExpressionAttributeValues={":account": {"S": account}},
    )
    for page in pages:
        for row in page["Items"]:
            plate = row["carNumber"]["S"]
            listing = row.get("detailPageNum", {}).get("S", "")
            urls = [v.get("S", "") for v in row.get("detail", {}).get("M", {}).get("images", {}).get("L", [])][:16]
            if (plate not in listed and row.get("isActive", {}).get("BOOL") is True
                    and row.get("uploadStatus", {}).get("S") != "NEEDS_REMOVAL"
                    and not row.get("paid", {}).get("BOOL") and int(row.get("uploadAttempts", {}).get("N", "0")) < 3
                    and listing and urls and all(url.strip() for url in urls)):
                yield plate, listing, urls


def has_archived_photos(client, plate, listing, urls):
    pages = client.get_paginator("query").paginate(
        TableName="bcar-prod-asset-references", KeyConditionExpression="listingId = :listing",
        FilterExpression="carNumber = :plate AND #kind = :vehicle",
        ProjectionExpression="#position, sourceUrl, sha256",
        ExpressionAttributeNames={"#kind": "type", "#position": "order"},
        ExpressionAttributeValues={":listing": {"S": f"thebestcar:{listing}"}, ":plate": {"S": plate},
                                   ":vehicle": {"S": "VEHICLE_IMAGE"}},
        ConsistentRead=True,
    )
    versions = [set() for _ in urls]
    for page in pages:
        for row in page["Items"]:
            i = int(row["order"]["N"])
            if 0 <= i < len(urls) and row["sourceUrl"]["S"] == urls[i]:
                versions[i].add(row["sha256"]["S"])
    return all(len(position) == 1 for position in versions)


def main():
    token, sheet = app_sheet("prod")
    sites = dict(sheets_call("get", token, sheet, f"{SITE_SHEET}!A2:B").get("values", []))
    users = sheets_call("get", token, sheet, f"{USER_SHEET}!A2:D").get("values", [])
    client = ddb()
    for user in users:
        if len(user) < 3 or user[0] not in ACCOUNTS:
            continue
        account, password, site = user[:3]
        try:
            plates, quota = free_listings(account, password, sites[site])
            if not quota or len(plates) < quota[0]:
                print(f"{account} quota={quota} listed={len(plates)} incomplete_management_list", flush=True)
                continue
            eligible = list(missing_assigned_cars(client, account, set(plates))) if quota[0] < quota[1] else []
            ready = [(plate, listing, len(urls)) for plate, listing, urls in eligible if has_archived_photos(client, plate, listing, urls)]
            print(f"{account} quota={quota} listed={len(plates)} eligible={len(eligible)} archived_candidates={ready}", flush=True)
        except (requests.RequestException, ValueError, KeyError, RuntimeError) as error:
            print(f"{account} audit_error={type(error).__name__}", flush=True)
        time.sleep(5)


if __name__ == "__main__":
    main()
