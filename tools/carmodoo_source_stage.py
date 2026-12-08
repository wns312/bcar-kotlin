"""Collect public Carmodoo-backed vehicle observations into a local staging manifest."""

import argparse
from dataclasses import dataclass
from datetime import datetime, timezone
import html
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time
from urllib.parse import parse_qs, urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from bs4 import BeautifulSoup


@dataclass(frozen=True)
class Site:
    origin: str
    home_feed: bool = False


SITES = {
    "suwoncar": Site("https://www.suwoncar.com", home_feed=True),
    "gyeonggicar": Site("https://www.nanoomacar.com"),
    "no1-kcar": Site("https://www.xn--k-car-7e0th66ie5hnifb8i.com"),
    "jym": Site("https://www.xn--299an00a3qhw7crzab9h.com"),
    "mideum": Site("https://www.xn--299at00a8pi1wbb7f.com"),
    "pocari": Site("https://pocaricar.com"),
    "insaeng": Site("https://xn--299a129a6ye1vbbxg.com"),
    "gojunyong": Site("https://yong-car.com"),
    "eutteum": Site("https://xn--299a49qonnwxbb7f.com"),
    "hangisa": Site("https://xn--ok0bo46a57o.com"),
}

DETAIL = "/car/carView.html"
REPORT = "/carCheck/carmodooPrint.do"
MAX_HTML_BYTES = 2 * 1024 * 1024
PUBLIC_FRAGMENT = re.compile(r'var p_url\s*=\s*"([^"]+)"\s*;\s*var p_data\s*=\s*"([^"]+)"')
CHARSET = re.compile(rb'''charset\s*=\s*["']?([a-zA-Z0-9_-]+)''')
SOLD = re.compile(r"판매\s*(?:완료|종료)|거래\s*완료")
PLATE = re.compile(r"(?:[가-힣]{2})?[0-9]{2,3}[가-힣][0-9]{4}")


def normal_host(url):
    return (urlsplit(url).hostname or "").removeprefix("www.")


def allowed_site_url(url, origin):
    parts = urlsplit(url)
    return (
        parts.scheme == "https" and parts.username is None and parts.password is None
        and parts.port in (None, 443) and normal_host(url) == normal_host(origin)
    )


class SiteRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not allowed_site_url(newurl, req.full_url):
            raise ValueError("The website redirected to another origin")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def site_reader(origin):
    opener = build_opener(SiteRedirect())
    next_request = 0.0

    def read(url):
        nonlocal next_request
        if not allowed_site_url(url, origin):
            raise ValueError("Unexpected origin for a staged listing")
        time.sleep(max(0, next_request - time.monotonic()))
        next_request = time.monotonic() + 1
        req = Request(url, headers={"User-Agent": "BCAR inventory staging", "Accept-Language": "ko-KR,ko;q=0.9"})
        with opener.open(req, timeout=12) as response:
            data = response.read(MAX_HTML_BYTES + 1)
            if len(data) > MAX_HTML_BYTES:
                raise ValueError("Public listing response is too large")
            meta = CHARSET.search(data[:8000])
            charset = response.headers.get_content_charset() or (meta[1].decode() if meta else "utf-8")
            encoding = "cp949" if charset.lower() in {"euc-kr", "ks_c_5601-1987"} else charset
            return response.url, data.decode(encoding, errors="replace")
    return read


def listed_vehicles(site, read, page):
    if site.home_feed:
        if page != 1:
            raise ValueError("This site's public home feed has one page")
        location, feed = read(site.origin + "/common/ajax/mainCarList.html")
        body = json.loads(feed)["onbox1"]
    else:
        location, body = read(site.origin + f"/car/carList.html?cho=1&page={page}")
        fragment = PUBLIC_FRAGMENT.search(body)
        if fragment:
            path = urljoin(location, html.unescape(fragment[1]))
            if urlsplit(path).path != "/car/_inc_carList.html":
                raise ValueError("Unexpected public vehicle list fragment")
            location, body = read(path + "?" + html.unescape(fragment[2]))

    result = {}
    for tag in BeautifulSoup(body, "html.parser").select('a[href*="carView.html"]'):
        url = urljoin(location, tag["href"])
        parts = urlsplit(url)
        key = parse_qs(parts.query).get("m_no", [""])[0]
        if parts.path == DETAIL and allowed_site_url(url, site.origin) and key.isascii() and key.isdecimal():
            result[key] = site.origin + DETAIL + "?m_no=" + key
    return result


def photo_list(detail, url, site):
    images = detail.select('a[name^="#imageB"] img[src]') or detail.select('img[name^="small_img_"][src]')
    photos = []
    for image in images:
        src = image["src"].strip()
        if not src:
            continue
        photo = urljoin(url, src)
        parts = urlsplit(photo)
        if (
            parts.scheme in {"http", "https"} and parts.username is None and parts.password is None
            and parts.hostname in {urlsplit(site.origin).hostname, "image.carmodoo.com", "photo.carmodoo.com"}
            and "nophoto" not in parts.path.lower()
        ):
            if parts.hostname == "image.carmodoo.com":
                photo = parts._replace(path=parts.path.removesuffix("__THUM")).geturl()
            photos.append(photo)
    return list(dict.fromkeys(photos))


def observation(source, site, listing_id, url, raw):
    page = BeautifulSoup(raw, "html.parser")
    detail = page.select_one("#detail_box")
    if detail is None or not allowed_site_url(url, site.origin):
        return None
    summary = detail.select_one(".carContTop")
    if summary is None or SOLD.search(summary.get_text(" ", strip=True)):
        return None
    fields = {
        key.get_text(strip=True): value.get_text(strip=True)
        for key, value in zip(summary.select("li .tit"), summary.select("li .txt"))
    }
    plate = re.sub(r"\s+", "", fields.get("차량번호", ""))
    if not PLATE.fullmatch(plate):
        return None
    photos = photo_list(detail, url, site)
    report = None
    frames = detail.select("iframe[src]")
    if not frames:
        frames = page.select('iframe[src*="ck.carmodoo.com/carCheck/"]')
        if len(frames) != 1:
            return None
    for frame in frames:
        link = urljoin(url, frame["src"])
        parts = urlsplit(link)
        if (parts.scheme == "https" and parts.netloc == "ck.carmodoo.com" and parts.path == REPORT
                and parse_qs(parts.query).get("checkNum")):
            report = link
            break
    if not photos or not report:
        return None
    return {
        "sourceListingId": f"{source}:{listing_id}", "listingUrl": url,
        "carNumber": plate, "observedAt": datetime.now(timezone.utc).isoformat(),
        "photoUrls": photos, "inspectionReportUrl": report,
        "detail": {key: fields[key] for key in ("차종", "연식", "주행거리", "색상", "연료", "변속기", "사고유무") if key in fields},
    }


def stage(source, limit, read=None, page=1):
    site = SITES[source]
    read = read or site_reader(site.origin)
    listed = listed_vehicles(site, read, page)
    candidates = []
    for listing_id, link in list(listed.items())[:limit]:
        url, raw = read(link)
        row = observation(source, site, listing_id, url, raw)
        if row:
            candidates.append(row)
    return len(listed), candidates


def save_manifest(path, source, candidates):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as out:
        temporary = Path(out.name)
        try:
            json.dump({"source": source, "listings": candidates}, out, ensure_ascii=False)
            out.flush()
            os.link(temporary, path)
        finally:
            temporary.unlink()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, choices=SITES)
    parser.add_argument("--limit", type=int, choices=range(1, 21), default=3, metavar="1..20")
    parser.add_argument("--page", type=int, default=1)
    parser.add_argument("--output", type=Path, help="write an internal staging manifest to a new path")
    args = parser.parse_args()
    try:
        if args.page < 1:
            raise ValueError("A public inventory page must be positive")
        listed, candidates = stage(args.source, args.limit, page=args.page)
        if args.output and candidates:
            save_manifest(args.output, args.source, candidates)
    except (OSError, ValueError, KeyError) as error:
        print(f"{args.source}: public inventory check failed ({type(error).__name__})", file=sys.stderr)
        return 1
    print(json.dumps({
        "source": args.source, "page": args.page, "listed": listed, "validated": len(candidates),
        "photoLinks": sum(len(row["photoUrls"]) for row in candidates),
    }))
    return 0 if candidates else 1


if __name__ == "__main__":
    raise SystemExit(main())
