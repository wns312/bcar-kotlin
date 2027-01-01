"""Compare current public listings. Never expose the plate, dealer or option text."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from html import unescape
from http.client import HTTPSConnection
import re

HOST = "chakeycatch.com"
PUBLIC_ID = r"^v[0-9a-f]{21}$"
LIMIT = 1024 * 1024
MIRRORS = {"suwoncar", "gyeonggicar", "no1-kcar", "jym", "mideum", "pocari",
           "insaeng", "gojunyong", "eutteum", "hangisa"}
PROJECTION = ("#active, #d.presentationNumber, #d.#options, #d.disclosureCheckedAt, "
              "#d.sourceKey, #d.optionEvidence")


def public_page(listing_id):
    if not re.fullmatch(PUBLIC_ID, listing_id):
        raise ValueError("Invalid public ID")
    return _read(f"/cars/{listing_id}/")


def _read(path):
    # A fixed origin, no redirects, no cookies, no caller-supplied URL or lookup key.
    conn = HTTPSConnection(HOST, timeout=4)
    try:
        conn.request("GET", path, headers={"User-Agent": "BCAR-Ops-Option-Trace/1"})
        response = conn.getresponse()
        if response.status != 200 or response.headers.get_content_type() != "text/html":
            return None
        data = response.read(LIMIT + 1)
        return data.decode("utf-8") if len(data) <= LIMIT else None
    finally:
        conn.close()


def public_fields(page, listing_id):
    if not page or f'<link rel="canonical" href="https://{HOST}/cars/{listing_id}/">' not in page:
        return None
    plates = re.findall(r"<dt>자동차등록번호</dt><dd>([^<]+)</dd>", page)
    filings = re.findall(r"<dt>제시신고번호</dt><dd>([^<]+)</dd>", page)
    lists = re.findall(r'<div id="vehicle-options"><ul class="vehicle-options">(.*?)</ul></div>', page, re.S)
    held = re.findall(r'<div id="vehicle-options"><p class="option-review" data-option-review="pending">'
                      r'<strong>검수 필요</strong>[^<]+</p></div>', page)
    if len(plates) != 1 or len(filings) != 1 or len(lists) + len(held) != 1 or page.count('id="vehicle-options"') != 1:
        return None
    if not re.fullmatch(r"(?:[가-힣]{2})?[0-9]{2,3}[가-힣][0-9]{4}", plates[0]):
        return None
    if not re.fullmatch(r"[0-9][0-9-]{2,31}", filings[0]):
        return None
    if held:
        return plates[0], filings[0], None
    items = re.findall(r"<li>([^<]+)</li>", lists[0])
    if not items or "".join(f"<li>{item}</li>" for item in items) != lists[0]:
        return None
    return plates[0], filings[0], [unescape(item) for item in items]


def source_kind(key):
    if key == "thebestcar":
        return key
    if key.startswith("carmodoo:") and key.removeprefix("carmodoo:") in MIRRORS:
        return key
    return "unknown"


def compare(listing_id, db, table):
    if not re.fullmatch(PUBLIC_ID, listing_id):
        raise ValueError("Invalid public ID")
    fields = public_fields(public_page(listing_id), listing_id)
    if fields is None:
        return {"status": "public_detail_unavailable"}
    plate, filing, published = fields
    item = db.get_item(
        TableName=table, Key={"carNumber": {"S": plate}}, ConsistentRead=True,
        ProjectionExpression=PROJECTION,
        ExpressionAttributeNames={"#active": "isActive", "#d": "detail", "#options": "options"},
    ).get("Item", {})
    detail = item.get("detail", {}).get("M", {})
    if item.get("isActive") != {"BOOL": True} or detail.get("presentationNumber", {}).get("S", "").strip() != filing:
        return {"status": "current_listing_unconfirmed"}
    raw = detail.get("options", {}).get("L")
    if not raw or not all(isinstance(v.get("S"), str) and v["S"].strip() for v in raw):
        return {"status": "stored_options_unavailable"}
    stored = list(dict.fromkeys(v["S"].strip() for v in raw))
    withheld = published is None
    published = published or []
    result = {
        "status": "review_required" if withheld else "compared", "stored_count": len(raw), "unique_count": len(stored),
        "public_count": len(published), "same_ordered_options": None if withheld else stored == published,
        "only_stored": len(set(stored) - set(published)),
        "only_public": len(set(published) - set(stored)),
        "option_source": "unknown", "detail_source": source_kind(detail.get("sourceKey", {}).get("S", "")),
    }
    observed = detail.get("disclosureCheckedAt", {}).get("S")
    if observed:
        stamp = datetime.fromisoformat(observed)
        if stamp.tzinfo:
            result["disclosure_checked_at"] = stamp.isoformat()
    # Historic detail.sourceKey describes photos. It may survive a mirror refresh.
    evidence = detail.get("optionEvidence", {}).get("M")
    if evidence:
        checked = int(evidence["checked"]["N"])
        unchecked = int(evidence["unchecked"]["N"])
        if checked < len(stored) or unchecked < 0:
            return {"status": "inconsistent_evidence"}
        result.update(option_source=source_kind(evidence["source"]["S"]), checked_icons=checked,
                      unchecked_icons=unchecked, all_icons_checked=unchecked == 0)
    return result


def first_car_picks(db, table):
    """Bound the compatibility view to the homepage first-car selection."""
    home = _read("/") or ""
    ids = re.findall(r'<article class="card" data-pick="first-car" data-car="(v[0-9a-f]{21})"', home)
    if not 1 <= len(ids) <= 6 or len(set(ids)) != len(ids):
        return {"status": "picks_unavailable"}

    def one(listing_id):
        try:
            return compare(listing_id, db, table)
        except Exception as exc:
            print("option comparison unavailable", type(exc).__name__)
            return {"status": "unavailable"}

    with ThreadPoolExecutor(max_workers=6) as pool:
        return {"listings": dict(zip(ids, pool.map(one, ids)))}
