"""One-off, resumable trade-only collection. Checkpoint only the remaining work."""

import argparse
import json
import os
import re
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from email.utils import parsedate_to_datetime

import boto3
import requests
import trade_chain as chain
from botocore.exceptions import ClientError
from bs4 import BeautifulSoup

REGION = "ap-northeast-2"
CARS = "bcar-prod-cars"
REFS = "bcar-prod-asset-references"
SITES = {
    "no1-kcar": "www.xn--k-car-7e0th66ie5hnifb8i.com",
    "jym": "www.xn--299an00a3qhw7crzab9h.com",
    "pocari": "pocaricar.com",
    "insaeng": "xn--299a129a6ye1vbbxg.com",
    "gojunyong": "yong-car.com",
    "eutteum": "xn--299a49qonnwxbb7f.com",
    "hangisa": "xn--ok0bo46a57o.com",
}
FIELDS = ("tradeType", "sellingDealer")
PARTS = 60
MAX_REQUESTS = 450


def segment(site, part):
    if not 0 <= part < PARTS:
        raise ValueError("Part out of range")
    return {
        "Segment": list(SITES).index(site) * PARTS + part,
        "TotalSegments": len(SITES) * PARTS,
    }


def check_size(rows):
    count = sum(map(len, rows.values()))
    if count > MAX_REQUESTS:
        raise SystemExit("Oversized part. No requests sent.")
    return count


def compact(s):
    return "".join(s.split())


def parse(data, car):
    try:
        html = data.decode("utf-8")
    except UnicodeDecodeError:
        html = data.decode("cp949", errors="replace")
    doc = BeautifulSoup(html, "lxml")
    box = doc.select_one("#detail_box")
    if not box:
        if not html.strip():
            return "empty"
        if re.search(
            r"접근.{0,8}(차단|제한)|과도한|접속.{0,8}제한|too many requests|forbidden|access denied|captcha|비정상적인|요청.{0,8}제한|인증이 필요",
            html,
            re.IGNORECASE,
        ):
            return "restricted"
        if re.search(r"판매.{0,3}(완료|종료)|삭제된|등록되지 않은|존재하지 않", html):
            return "removed"
        if re.search(r"로그인|login", html, re.IGNORECASE):
            return "login"
        return "no_detail_small" if len(data) < 4096 else "no_detail"
    top = box.select_one(".carContTop")
    if not top or re.search("판매완료|판매종료|거래완료", compact(top.get_text())):
        return "inactive"
    ids = set(re.findall(r"/l\.php\?no=(\d+)", html))
    if ids and ids != {car["detailPageNum"]}:
        return "different_listing"

    def field(*names):
        matches = [
            label.parent.select_one("span.txt")
            for label in top.select("li span.tit")
            if compact(label.get_text()) in names
        ]
        return matches[0] if len(matches) == 1 else None

    plate = field("차량번호")
    if not plate or compact(plate.get_text()) != compact(car["carNumber"]):
        return "different_plate"
    number = field("제시번호")
    expected = car["detail"].get("presentationNumber", "")
    if expected and (not number or compact(number.get_text()) != compact(expected)):
        return "different_presentation"
    method = field("판매방식/동의여부", "판매방식", "매매유형")
    if not method:
        return "missing_method"
    trade = compact("".join(method.find_all(string=True, recursive=False)))
    if trade == "매매알선":
        names = [
            m[1].strip()
            for help_text in method.select(".help_cont")
            for line in help_text.get_text("\n").splitlines()
            if (m := re.fullmatch(r"판매상사\s*[:：]\s*(.+)", line.strip()))
        ]
    elif trade == "직접매도":
        names = [
            p.get_text(strip=True).removeprefix("상사명").strip()
            for p in box.select(".seller p")
            if p.span and p.span.get_text(strip=True) == "상사명"
        ]
    else:
        return "unknown_trade"
    if len(names) != 1:
        return "missing_dealer"
    dealer = names[0]
    if (
        not re.fullmatch(r"[가-힣a-zA-Z0-9㈜()（）.·& +_-]{1,80}", dealer)
        or not any(c.isalpha() for c in dealer)
        or sum(c.isdigit() for c in dealer) >= 9
        or compact(dealer)
        in {"개인", "개인판매자", "개인소유", "없음", "미확인", "미정", "정보없음"}
    ):
        return "unverified_dealer"
    return {"tradeType": trade, "sellingDealer": dealer}


def stopped(cars):
    return (
        cars.get_item(
            Key={"carNumber": "_control"},
            ProjectionExpression="stopDetail",
            ConsistentRead=True,
        )
        .get("Item", {})
        .get("stopDetail", False)
    )


def acquire(refs, site):
    key = {"listingId": "asset-request-gate:carmodoo:" + site, "referenceId": "source"}
    while True:
        now = int(time.time() * 1000)
        try:
            refs.update_item(
                Key=key,
                UpdateExpression="SET nextRequestAt = :now + if_not_exists(requestIntervalMs, :interval)",
                ConditionExpression="attribute_not_exists(pausedStatus) AND (attribute_not_exists(nextRequestAt) OR nextRequestAt <= :now) AND (attribute_not_exists(requestIntervalMs) OR requestIntervalMs BETWEEN :lo AND :hi)",
                ExpressionAttributeValues={
                    ":now": now,
                    ":interval": 1000,
                    ":lo": 250,
                    ":hi": 10000,
                },
            )
            return True
        except ClientError as e:
            if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
            state = refs.get_item(Key=key, ConsistentRead=True)["Item"]
            if (
                "pausedStatus" in state
                or not 250 <= state.get("requestIntervalMs", 1000) <= 10000
            ):
                return False
            wait = int(state.get("nextRequestAt", now)) - now
            if wait > 30000:
                return False
            time.sleep(max(0.1, wait / 1000))


def update(cars, car, observed):
    original = car["detail"]
    if any(
        key in original and original[key] != value for key, value in observed.items()
    ):
        return "conflict"
    if all(key in original for key in FIELDS):
        return "complete"
    key = {"carNumber": car["carNumber"]}
    try:
        result = cars.update_item(
            Key=key,
            UpdateExpression="SET #d.tradeType=if_not_exists(#d.tradeType,:t), #d.sellingDealer=if_not_exists(#d.sellingDealer,:s)",
            ConditionExpression="isActive=:on AND detailPageNum=:id AND #d=:original",
            ExpressionAttributeNames={"#d": "detail"},
            ExpressionAttributeValues={
                ":on": True,
                ":id": car["detailPageNum"],
                ":original": original,
                ":t": observed["tradeType"],
                ":s": observed["sellingDealer"],
            },
            ReturnValues="ALL_NEW",
        )
    except ClientError as e:
        if e.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return "changed"
        raise
    if result["Attributes"]["detail"] != original | observed:
        raise RuntimeError("Update verification failed")
    return "saved_broker" if observed["tradeType"] == "매매알선" else "saved_direct"


def retry_after(value):
    if not value:
        return 0
    try:
        if value.isdigit():
            return time.time() + int(value)
        return parsedate_to_datetime(value).timestamp()
    except (ValueError, TypeError, OverflowError):
        return 0


def read_page(http, origin, car, parser=parse):
    try:
        url = origin + "/car/carView.html?m_no=" + car["detailPageNum"]
        with http.get(
            url,
            headers={"Referer": origin + "/car/carList.html"},
            allow_redirects=False,
            timeout=(15, 15),
            stream=True,
        ) as resp:
            if resp.status_code in (403, 429):
                http.resume_at = retry_after(resp.headers.get("Retry-After"))
            if resp.status_code != 200:
                return "http_" + str(resp.status_code)
            data = bytearray()
            for part in resp.iter_content(65536):
                data.extend(part)
                if len(data) > 2 * 1024 * 1024:
                    return "oversize"
            return parser(data, car)
    except requests.RequestException as error:
        return type(error).__name__


class SharedPacing:
    def __init__(self):
        self.lock = threading.Lock()
        self.halt = threading.Event()
        self.next_request = 0

    def permit(self, refs, site):
        with self.lock:
            if self.halt.wait(max(0, self.next_request - time.monotonic())):
                return False
            if not acquire(refs, site):
                return False
            self.next_request = time.monotonic() + 0.52
            return not self.halt.is_set()


def run(site, rows, db, mode, pacing, parser=None):
    cars, refs = db.Table(CARS), db.Table(REFS)
    counts = Counter()
    retry = False
    hold = None
    streak = 0
    with requests.Session() as http:
        for i, car in enumerate(rows):
            if i % 20 == 0 and stopped(cars):
                pacing.halt.set()
                counts["stopped"] += 1
                break
            if not pacing.permit(refs, site):
                retry = True
                counts["paused"] += 1
                break
            observed = read_page(http, "https://" + SITES[site], car, parser=parser or parse)
            if isinstance(observed, dict):
                outcome = update(cars, car, observed)
                if mode == "pilot" and outcome.startswith("saved"):
                    after = cars.get_item(
                        Key={"carNumber": car["carNumber"]}, ConsistentRead=True
                    )["Item"]
                    if after != {**car, "detail": car["detail"] | observed}:
                        raise RuntimeError("Pilot readback mismatch")
                streak = 0
            else:
                outcome = observed
                streak += 1
            counts[outcome] += 1
            if outcome in (
                "http_401",
                "http_403",
                "http_429",
                "SSLError",
                "restricted",
                "login",
            ):
                # Hand off to a new batch. Never request a denied source again
                # without an explicit retry window or a reviewed new run.
                hold = getattr(http, "resume_at", 0)
                retry = True
                break
            if (
                outcome
                in (
                    "ConnectTimeout",
                    "ReadTimeout",
                    "ConnectionError",
                    "ChunkedEncodingError",
                    "empty",
                )
                or outcome in ("no_detail", "no_detail_small")
                and streak >= 2
                or outcome in ("http_500", "http_502", "http_503", "http_504")
                or streak >= 8
            ):
                retry = True
                break
            if (i + 1) % 250 == 0:
                print(
                    "TRADE progress", site, i + 1, len(rows), dict(counts), flush=True
                )
    print("TRADE final", site, len(rows), dict(counts), flush=True)
    return counts, retry, hold


def scan(db, site, mode, part):
    table = db.Table(CARS)
    rows = []
    args = dict(
        **segment(site, part),
        ConsistentRead=True,
        FilterExpression="isActive=:on AND attribute_exists(#d.modelYear) AND (attribute_not_exists(#d.tradeType) OR attribute_not_exists(#d.sellingDealer))",
        ExpressionAttributeNames={"#d": "detail"},
        ExpressionAttributeValues={":on": True},
    )
    while True:
        page = table.scan(**args)
        for car in page["Items"]:
            if not re.fullmatch("[0-9]{1,18}", car.get("detailPageNum", "")) or car[
                "carNumber"
            ].startswith("_"):
                continue
            rows.append(car)
            if mode == "pilot" and len(rows) >= 2:
                return rows
        if not page.get("LastEvaluatedKey"):
            return rows
        args["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def bound(rows):
    # A large part is resumed from the DB in the next batch.
    capacity = MAX_REQUESTS
    batch = {}
    overflow = set()
    for site, items in rows.items():
        batch[site] = items[:capacity]
        capacity -= len(batch[site])
        if len(items) > len(batch[site]):
            overflow.add(site)
    return batch, overflow


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("pilot", "apply"))
    args = parser.parse_args()
    mode = args.mode
    state = chain.load("checkpoint")
    if not state["todo"]:
        print("TRADE no pending batches")
        return
    part = state["todo"][0]
    targets = state["pending"] or list(SITES)
    chain.wait_for_window(state)
    allowed = chain.eligible(state, SITES)
    if (
        boto3.client("sts", region_name=REGION).get_caller_identity()["Account"]
        != "313736530215"
    ):
        raise RuntimeError("Wrong account")
    dbs = {
        site: boto3.Session(region_name=REGION).resource("dynamodb") for site in targets
    }
    pacing = SharedPacing()

    def worker(site):
        try:
            return run(site, batch[site], dbs[site], mode, pacing)
        except Exception:
            pacing.halt.set()
            raise

    with ThreadPoolExecutor(max_workers=len(SITES)) as pool:
        rows = dict(
            zip(
                targets,
                pool.map(lambda site: scan(dbs[site], site, mode, part), targets),
            )
        )
        total_planned = sum(map(len, rows.values()))
        batch, remaining = bound({site: rows[site] for site in allowed})
        remaining.update(site for site in targets if site not in allowed and rows[site])
        planned = check_size(batch)
        print("TRADE plan", part, planned, "outstanding", total_planned, flush=True)
        outcomes = dict(zip(batch, pool.map(worker, batch)))
    results = {site: result[0] for site, result in outcomes.items()}
    remaining.update(site for site, (_, retry, _) in outcomes.items() if retry)
    holds = {site: hold for site, (_, _, hold) in outcomes.items() if hold is not None}
    total = sum(results.values(), Counter())
    saved = total["saved_broker"] + total["saved_direct"]
    print("TRADE total", part, planned, dict(total), flush=True)
    if total["stopped"] or (mode == "pilot" and (remaining or (planned and not saved))):
        raise SystemExit("Collection stopped or pilot incomplete")
    for site, counts in results.items():
        if counts["http_429"] and not holds.get(site):
            holds[site] = time.time() + 60 * 2 ** state["idle"].get(site, 0)
    chain.advance(state, results, sorted(remaining), holds)
    chain.save(state, "checkpoint")
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
            print(
                f"구간 {part} · 대상 {total_planned}대 · 저장 {saved}대 · 이번 실행 누적 {state['saved']}대",
                file=summary,
            )
            print("\n`" + json.dumps(dict(total), sort_keys=True) + "`", file=summary)


if __name__ == "__main__":
    main()
