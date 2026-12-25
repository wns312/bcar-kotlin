"""Notify IndexNow of changes to public ChaKey Catch HTML after a release goes live."""

import json
from http.client import HTTPException
from pathlib import Path
import re
from time import sleep
from urllib.error import HTTPError
from urllib.request import Request, urlopen

HOST = "chakeycatch.com"
CUSTOMER_ORIGIN = f"https://{HOST}/"
# One participating endpoint shares the submission with the other engines.
ENDPOINT = "https://searchadvisor.naver.com/indexnow"
BATCH_SIZE = 10_000
CONFIG = Path(__file__).resolve().parents[1] / "geo-publisher/pages/src/indexnow.json"
DETAIL = re.compile(r"cars/v[a-f0-9]{21}/index\.html")


def changed_urls(previous, partitions, themes):
    """Compare the actual HTML object IDs, including pages removed from this release."""
    fixed = {"index.html": "", "cars/index.html": "cars/"}
    for slug in themes:
        if not re.fullmatch("[a-z0-9-]+", slug):
            raise ValueError("Invalid theme slug")
        fixed[f"_geo-themes/{slug}/index.html"] = f"cars/themes/{slug}/"

    def public_pages(maps):
        result = {}
        for routes in maps:
            for path, fingerprint in routes.items():
                if path in fixed:
                    result[fixed[path]] = fingerprint
                elif DETAIL.fullmatch(path):
                    result[path.removesuffix("index.html")] = fingerprint
        return result

    old = public_pages([previous])
    new = public_pages(partitions.values())
    return sorted(CUSTOMER_ORIGIN + path for path in old.keys() | new.keys() if old.get(path) != new.get(path))


def submit_batch(key, urls):
    payload = {"host": HOST, "key": key, "keyLocation": f"{CUSTOMER_ORIGIN}{key}.txt", "urlList": urls}
    request = Request(ENDPOINT, data=json.dumps(payload, separators=(",", ":")).encode(),
                      headers={"Content-Type": "application/json; charset=utf-8"})
    for attempt in range(2):
        try:
            with urlopen(request, timeout=12) as response:
                status = response.status
        except HTTPError as error:
            status = error.code
            error.close()
        except (OSError, HTTPException):
            if attempt:
                raise
            status = None
        if attempt or (status is not None and status < 500 and status != 403):
            return status
        sleep(5)


def notify_changes(previous, partitions):
    # This is a best-effort notification. A search engine failure must never
    # turn a completed publication into a failed or rolled-back inventory job.
    try:
        config = json.loads(CONFIG.read_text(encoding="utf-8"))
        key = config["key"]
        if not re.fullmatch(r"[a-zA-Z0-9-]{8,128}", key):
            raise ValueError("Invalid IndexNow key")
        urls = changed_urls(previous, partitions, config["themes"])
        for start in range(0, len(urls), BATCH_SIZE):
            batch = urls[start:start + BATCH_SIZE]
            status = submit_batch(key, batch)
            if status not in (200, 202):
                print(f"IndexNow HTTP {status}: {len(urls) - start} URLs not confirmed. Check the public sitemap.")
                return
            print(f"IndexNow HTTP {status}: {len(batch)} changed URLs submitted.")
    except Exception as error:
        print(f"IndexNow notification incomplete ({type(error).__name__}). Check the public sitemap.")
