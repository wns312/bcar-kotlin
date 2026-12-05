# /// script
# requires-python = ">=3.11"
# dependencies = ["beautifulsoup4", "boto3", "google-auth", "requests"]
# ///
"""Inspect the target login session and its redirect without exposing credentials."""

import json
from urllib.parse import urljoin, urlsplit

import requests
from bs4 import BeautifulSoup

from bcar_admin import BROWSER_UA, SITE_SHEET, USER_SHEET, app_sheet, sheets_call

SITES = ("수원", "평택", "당진", "하남", "안산")
PREVIEW_ACCOUNTS = {"k651013", "bestcar010", "k7746"}


def inspect(base):
    login = f"https://ssl.{base}/membership/login"
    manage = f"https://car.{base}/my/car"
    for mode, url, params in (("encoded", login, {"url": manage}), ("plain", f"{login}?url={manage}", None)):
        try:
            response = requests.get(url, params=params, headers={"User-Agent": BROWSER_UA}, timeout=15)
        except requests.RequestException as issue:
            print(json.dumps({"base": base, "mode": mode, "error": type(issue).__name__}), flush=True)
            continue
        html = BeautifulSoup(response.text, "html.parser")
        observed = urlsplit(response.url)
        forms = []
        for form in html.select("form"):
            inputs = [{key: node.get(key) for key in ("name", "id", "type", "autocomplete") if node.get(key)}
                      for node in form.find_all(["input", "button"]) if node.get("type") != "hidden"]
            if not inputs:
                continue
            forms.append({"action": urlsplit(form.get("action", "")).path,
                          "method": form.get("method"), "inputs": inputs})
        for_frame = [urlsplit(frame.get("src", "")).path for frame in html.select("iframe[src]")]
        content = html.get_text(" ", strip=True)
        print(json.dumps({"base": base, "mode": mode, "status": response.status_code,
                          "host": observed.hostname, "path": observed.path,
                          "legacy_selector": bool(html.select_one("#content > form > fieldset > div.form_inputbox > div:nth-child(1) > input")),
                          "blocked_markers": [word for word in ("IP 접근", "보안문자", "Access Denied", "Forbidden", "captcha") if word in content],
                          "frames": for_frame, "forms": forms}, ensure_ascii=False), flush=True)


def inspect_session(account, password, base):
    login = f"https://ssl.{base}/membership/login"
    manage = f"https://car.{base}/my/car"
    allowed = {f"ssl.{base}", f"car.{base}"}
    with requests.Session() as session:
        session.headers["User-Agent"] = BROWSER_UA
        try:
            initial = session.get(login, params={"url": manage}, allow_redirects=False, timeout=15)
            response = session.post(login, data={"id": account, "passwd": password}, allow_redirects=False, timeout=20)
            steps = []
            while len(steps) < 5:
                loc = response.headers.get("Location")
                target = urlsplit(urljoin(response.url, loc)) if loc else None
                steps.append({"status": response.status_code, "next_host": target.hostname if target else None,
                              "next_path": target.path if target else None})
                if response.status_code not in (301, 302, 303) or not target or target.scheme != "https" or target.hostname not in allowed:
                    break
                response = session.get(target.geturl(), allow_redirects=False, timeout=15)
            page = session.get(manage, allow_redirects=False, timeout=15)
            manager = BeautifulSoup(page.text, "html.parser").select_one("#_carManagement") is not None
            print(json.dumps({"base": base, "initial_get": initial.status_code, "post_redirects": steps,
                              "management_status": page.status_code, "managed": manager,
                              "cookie_domains": sorted({cookie.domain for cookie in session.cookies})}), flush=True)
        except requests.RequestException as issue:
            print(json.dumps({"base": base, "session_error": type(issue).__name__}), flush=True)


token, sheet = app_sheet("prod")
sites = dict(sheets_call("get", token, sheet, f"{SITE_SHEET}!A2:B").get("values", []))
for row in sheets_call("get", token, sheet, f"{USER_SHEET}!A2:D").get("values", []):
    if len(row) >= 3 and row[0] in PREVIEW_ACCOUNTS:
        inspect_session(row[0], row[1], sites[row[2]])
