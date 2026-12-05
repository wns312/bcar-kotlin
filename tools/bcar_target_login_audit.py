# /// script
# requires-python = ">=3.11"
# dependencies = ["beautifulsoup4", "boto3", "google-auth", "requests"]
# ///
"""Read public target login forms without entering credentials."""

import json
from urllib.parse import urlsplit

import requests
from bs4 import BeautifulSoup

from bcar_admin import BROWSER_UA, SITE_SHEET, app_sheet, sheets_call

SITES = ("수원", "평택", "당진", "하남", "안산")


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


token, sheet = app_sheet("prod")
sites = dict(sheets_call("get", token, sheet, f"{SITE_SHEET}!A2:B").get("values", []))
for site in SITES:
    inspect(sites[site])
