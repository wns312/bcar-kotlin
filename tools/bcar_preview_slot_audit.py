# /// script
# requires-python = ">=3.11"
# dependencies = ["beautifulsoup4", "boto3", "google-auth", "requests"]
# ///
"""Find inactive source vehicles still occupying a free registration slot."""

import re
import time

import requests
from bs4 import BeautifulSoup

from bcar_admin import BROWSER_UA, SITE_SHEET, USER_SHEET, app_sheet, ddb, sheets_call, table

ACCOUNTS = {"areum77", "k7746"}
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

            for row in management.select(":scope > table > tbody > tr"):
                checkbox = row.select_one("td.align-c > input[type=checkbox]")
                plate = row.select_one("td.photo > a > span")
                if checkbox is not None and checkbox.get("data-payment-yn") == "n" and plate is not None:
                    number = plate.get_text(strip=True).replace(" ", "")
                    if VEHICLE_NUMBER.fullmatch(number):
                        plates.add(number)
            page += 1
            if page <= page_count:
                time.sleep(2)

    return sorted(plates), quota


def inactive_cars(plates):
    client = ddb()
    name = table("prod")
    for start in range(0, len(plates), 100):
        batch = plates[start : start + 100]
        response = client.batch_get_item(RequestItems={name: {
            "Keys": [{"carNumber": {"S": plate}} for plate in batch],
            "ProjectionExpression": "carNumber, isActive, assignedUserId, uploadStatus, paid",
            "ConsistentRead": True,
        }})
        if response.get("UnprocessedKeys"):
            raise RuntimeError("Some vehicles could not be read")
        for row in response.get("Responses", {}).get(name, []):
            if row.get("isActive", {}).get("BOOL") is False and not row.get("paid", {}).get("BOOL"):
                yield row


def main():
    token, sheet = app_sheet("prod")
    sites = dict(sheets_call("get", token, sheet, f"{SITE_SHEET}!A2:B").get("values", []))
    users = sheets_call("get", token, sheet, f"{USER_SHEET}!A2:D").get("values", [])
    for user in users:
        if len(user) < 3 or user[0] not in ACCOUNTS:
            continue
        account, password, site = user[:3]
        try:
            plates, quota = free_listings(account, password, sites[site])
            removals = [row["carNumber"]["S"] for row in inactive_cars(plates)
                        if row.get("assignedUserId", {}).get("S", account) == account]
            print(f"{account} quota={quota} free_listings={len(plates)} inactive_candidates={removals}", flush=True)
        except (requests.RequestException, ValueError, KeyError, RuntimeError) as error:
            print(f"{account} audit_error={type(error).__name__}", flush=True)
        time.sleep(5)


if __name__ == "__main__":
    main()
