# /// script
# requires-python = ">=3.11"
# dependencies = ["boto3", "beautifulsoup4"]
# ///
"""Recheck the exact scheduled takeover exclusions against public detail-page text."""

from collections import Counter, deque
from datetime import datetime, timedelta
import json
import os
import re
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from bs4 import BeautifulSoup
import boto3
from bcar_detail_schedule_audit import ASSIGNMENT, SUBMITTED, read_lines

HOSTS = {
    "gyeonggicar": "www.nanoomacar.com",
    "no1-kcar": "www.xn--k-car-7e0th66ie5hnifb8i.com",
    "jym": "www.xn--299an00a3qhw7crzab9h.com",
    "pocari": "pocaricar.com",
    "insaeng": "xn--299a129a6ye1vbbxg.com",
    "gojunyong": "yong-car.com",
    "eutteum": "xn--299a49qonnwxbb7f.com",
    "hangisa": "xn--ok0bo46a57o.com",
    "thebestcar": "thebestcar.kr",
}
EXCLUSION = re.compile(r"승계 매물 제외: (.+?) \(m_no=(\d{1,18})\)")
RULE = re.compile(r"(리스|렌트)\s*(승계|차량)|운용\s?리스|장기\s?렌트")
SOLD = re.compile(r"판매\s*(완료|종료)|거래\s*완료")
SIGNALS = {
    "승계": r"승계",
    "리스": r"리스(?!트)",
    "장기렌트": r"장기\s*(?:렌트|대여)",
    "리스/렌트차량": r"(?:리스|렌트)\s*차량",
    "운용/금융리스": r"(?:운용|금융)\s*리스",
    "월납입금": r"월\s*(?:납입(?:금)?|리스료|렌트료|대여료|불입금)",
    "잔여기간/납입횟수": r"(?:잔여|남은|잔존)\s*(?:기간|납입|횟수|개월)|남은\s*\d+\s*(?:회|개월)",
    "계약만기/인수금": r"계약\s*(?:만기|기간)|(?:만기|계약종료)\s*(?:시|후|일|인수)|인수금|잔존가(?:치|액)",
    "보증/선납/지원금": r"보증금|선납금|인도금|승계지원금",
    "현금판매/완납": r"현금\s*(?:판매|구매)|(?:완납|중도\s*상환|리스\s*종료)",
    "승계불가": r"승계\s*(?:불가|안\s*됨|아님|[xX]\b)",
}
PATTERNS = {label: re.compile(expr) for label, expr in SIGNALS.items()}
MAX_BODY = 2 * 1024 * 1024


def collect_exclusions(batch, logs, since, end):
    parents = [item for page in batch.get_paginator("list_jobs").paginate(
        jobQueue="bcar-prod-queue", filters=[{"name": "JOB_NAME", "values": ["collect-draft"]}],
    ) for item in page["jobSummaryList"] if since <= item["createdAt"] < end]
    if len(parents) != 1:
        raise RuntimeError("Expected one scheduled listing job in the selected window")
    parent = batch.describe_jobs(jobs=[parents[0]["jobId"]])["jobs"][0]
    pending = deque(match[2] for _, message in read_lines(logs, parent) for match in SUBMITTED.finditer(message))
    seen = set()
    matches = {}
    while pending:
        group = []
        while pending and len(group) < 100:
            job_id = pending.popleft()
            if job_id not in seen:
                seen.add(job_id)
                group.append(job_id)
        if not group:
            continue
        for job in batch.describe_jobs(jobs=group)["jobs"]:
            site = None
            for _, message in read_lines(logs, job):
                if assignment := ASSIGNMENT.search(message):
                    site = assignment[3].split(":", 1)[1]
                if excluded := EXCLUSION.search(message):
                    plate = re.sub(r"\s+", "", excluded[1])
                    matches[(plate, excluded[2])] = site
                pending.extend(match[2] for match in SUBMITTED.finditer(message))
    return [(plate, listing, site) for (plate, listing), site in matches.items()]


class SameSiteOnly(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        original, target = urlsplit(req.full_url), urlsplit(newurl)
        if (target.scheme != "https" or target.username or target.password or target.port not in (None, 443)
                or target.hostname.removeprefix("www.") != original.hostname.removeprefix("www.")):
            raise ValueError("Unexpected redirect")
        if target.path != "/car/carView.html" or target.query != original.query:
            raise ValueError("Unexpected detail redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class PublicDetailReader:
    def __init__(self):
        self.opener = build_opener(SameSiteOnly())
        self.paused = set()
        self.requested_at = 0

    def read(self, site, listing, plate):
        if site not in HOSTS or site in self.paused:
            return {"state": "source_paused_or_unknown"}
        time.sleep(max(0, self.requested_at + 1.1 - time.monotonic()))
        self.requested_at = time.monotonic()
        scheme = "http" if site == "thebestcar" else "https"
        url = f"{scheme}://{HOSTS[site]}/car/carView.html?m_no={listing}"
        try:
            with self.opener.open(Request(url, headers={"User-Agent": "BCAR listing text audit"}), timeout=8) as response:
                data = response.read(MAX_BODY + 1)
                if len(data) > MAX_BODY:
                    return {"state": "body_too_large"}
                match = re.search(rb'charset\s*=\s*["\']?([A-Za-z0-9_-]+)', data[:8192], re.IGNORECASE)
                encoding = response.headers.get_content_charset() or (match[1].decode() if match else "utf-8")
                if encoding.lower() in ("euc-kr", "ks_c_5601-1987"):
                    encoding = "cp949"
                page = BeautifulSoup(data.decode(encoding, errors="replace"), "html.parser")
        except HTTPError as failure:
            if failure.code in (403, 429) or failure.headers.get("Retry-After"):
                self.paused.add(site)
            return {"state": f"HTTP_{failure.code}"}
        except (URLError, TimeoutError, OSError, LookupError, ValueError) as failure:
            return {"state": "unavailable", "error": type(getattr(failure, "reason", failure)).__name__}
        panel = page.select_one("#detail_box")
        if not panel:
            return {"state": "detail_unavailable"}
        summary = panel.select_one(".carContTop")
        if not summary:
            return {"state": "detail_unavailable"}
        if SOLD.search(summary.get_text(" ", strip=True)):
            return {"state": "sold"}
        plates = [re.sub(r"\s+", "", row.select_one(".txt").get_text(" ", strip=True)) for row in summary.select("li")
                  if row.select_one(".tit") and row.select_one(".tit").get_text(strip=True) == "차량번호" and row.select_one(".txt")]
        if plates != [plate]:
            return {"state": "identity_unverified"}
        return inspect_text(page, panel)


def inspect_text(page, panel):
    # These selectors identify the vehicle title, data panel, and seller description.
    sections = {
        "title": ".detailtitle",
        "description": ".detailbox, .detail_description, .car_description, .carContBottom",
    }
    evidence = {}
    for part, selector in sections.items():
        text = " ".join(element.get_text(" ", strip=True) for element in panel.select(selector))
        evidence[part] = [label for label, pattern in PATTERNS.items() if pattern.search(text)]
    marks = set(evidence["title"] + evidence["description"])
    detail_text = panel.get_text(" ", strip=True)
    full_text = page.get_text(" ", strip=True)
    # Report only controlled labels. No page text, URL, or listing identifiers leave the runner.
    if "승계불가" not in marks and ("승계" in evidence["title"] or (
            "승계" in evidence["description"] and marks & {"리스", "장기렌트", "리스/렌트차량", "운용/금융리스"})):
        state = "vehicle_text_explicit_takeover"
    elif marks & {"리스", "장기렌트", "리스/렌트차량", "운용/금융리스"}:
        state = "vehicle_text_lease_or_rental"
    elif RULE.search(detail_text):
        state = "other_detail_text_only"
    elif RULE.search(full_text):
        state = "outside_vehicle_panel_only"
    else:
        state = "rule_phrase_not_seen"
    return {"state": state, "evidence": evidence}


def main():
    start = datetime.fromisoformat(os.environ["BCAR_R2_AUDIT_SINCE"])
    assert start.tzinfo is not None
    session = boto3.Session(region_name="ap-northeast-2")
    assert session.client("sts").get_caller_identity()["Account"] == "313736530215"
    records = collect_exclusions(session.client("batch"), session.client("logs"), int(start.timestamp() * 1000),
                                 int((start + timedelta(minutes=30)).timestamp() * 1000))
    if len(records) != 42:
        raise RuntimeError(f"Expected 42 unique exclusions, read {len(records)}")
    print("TAKEOVER_AUDIT_COUNT 42", flush=True)
    reader = PublicDetailReader()
    counts = Counter()
    for number, (plate, listing, site) in enumerate(records, 1):
        observation = reader.read(site, listing, plate)
        state = observation["state"]
        primary = None
        if state not in ("vehicle_text_explicit_takeover", "HTTP_403", "HTTP_429", "source_paused_or_unknown"):
            primary = reader.read("thebestcar", listing, plate)
            primary_state = primary["state"]
            if primary_state in ("vehicle_text_explicit_takeover", "vehicle_text_lease_or_rental"):
                state = primary_state
        counts[state] += 1
        row = {"number": number, "site": site, "final_state": state, "assigned_site": observation, "primary": primary}
        print("TAKEOVER_AUDIT_ROW " + json.dumps(row, ensure_ascii=False), flush=True)
    print("TAKEOVER_AUDIT_TOTAL " + json.dumps(counts), flush=True)


if __name__ == "__main__":
    main()
