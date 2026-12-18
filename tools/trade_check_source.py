"""Inspect response in memory. Return only fixed, non-identifying diagnostic categories."""

import re

from bs4 import BeautifulSoup

import trade_backfill as tb


def classify(body, car):
    outcome = tb.parse(body, car)
    if isinstance(outcome, dict):
        if any(
            k in car["detail"] and car["detail"][k] != v for k, v in outcome.items()
        ):
            return "field_conflict"
        return (
            "verified"
            if car["detail"].get("presentationNumber")
            else "unknown_identity"
        )
    if outcome not in ("different_presentation", "no_detail_small", "no_detail"):
        return outcome
    try:
        html = body.decode("utf8")
    except UnicodeDecodeError:
        html = body.decode("cp949", errors="replace")
    neat = tb.compact(html)
    if outcome == "different_presentation":
        doc = BeautifulSoup(html, "lxml")
        tags = [
            tag.parent.select_one("span.txt")
            for tag in doc.select("#detail_box .carContTop li span.tit")
            if tb.compact(tag.get_text()) == "제시번호"
        ]
        if len(tags) != 1 or not tags[0] or not tb.compact(tags[0].get_text()):
            return "presentation_absent"
        original = tb.compact(car["detail"]["presentationNumber"])
        current = tb.compact(tags[0].get_text())

        def norm(s):
            return re.sub(r"[-./]", "", s)

        if norm(original) and norm(original) == norm(current):
            return "presentation_punctuation"
        return "presentation_changed"
    for label, pattern in [
        (
            "sale_ended",
            r"판매.{0,8}(완료|종료|중단)|거래완료|매각|매매완료|판매된|팔린|soldout",
        ),
        (
            "unavailable",
            r"없[는습]|존재하지|만료|삭제|종료|없는매물|미등록|미노출|광고.{0,8}(불가|중지|중단|종료)|비공개",
        ),
        ("identity_gate", r"인증|권한|차단|로그인|접근|forbidden|captcha|거부|제한"),
        ("incorrect_request", r"잘못|파라미터|비정상|오류|요청|유효하지"),
        ("redirect_only", r"location[.=]|history.back|http-equiv=.refresh"),
        ("notice_only", r"alert\("),
    ]:
        if re.search(pattern, neat, re.I):
            return label
    return outcome


def probe(rows, start, cutoff):
    """Only GETs on the assigned approved sources. No listing writes or saved payloads."""
    import time
    import requests
    import boto3
    from collections import Counter
    from datetime import datetime
    from botocore.exceptions import ClientError

    def clock(value):
        if not value:
            return "-"
        date = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if date < start:
            return "prior"
        return date.strftime("%H%M")

    events = {}
    counters = Counter()
    client = boto3.client("logs", region_name=tb.REGION)
    try:
        for page in client.get_paginator("filter_log_events").paginate(
            logGroupName="/aws/batch/bcar-prod",
            startTime=int(start.timestamp() * 1000),
            endTime=int(time.time() * 1000),
            filterPattern='?"올림" ?"업로드 실패" ?"분류 불가" ?"Draft scan completed" ?"Saving " ?"assigned="',
        ):
            for event in page["events"]:
                message = event["message"]
                when = datetime.fromtimestamp(
                    event["timestamp"] / 1000, tz=cutoff.tzinfo
                )
                phase = "during" if when < cutoff else "after"
                draft = re.search(
                    r"new=(\d+), updated=(\d+), deactivated=(\d+)", message
                )
                if draft:
                    print(
                        "CHECK batch",
                        phase,
                        when.strftime("%H%M"),
                        "draft new/updated/deactivated",
                        *draft.groups(),
                    )
                if re.search(r"Saving \d+ cars to bcar-prod-cars", message):
                    counters[(phase, "save_calls")] += 1
                found = re.search(
                    r"(올림 \d+/\d+|업로드 실패|분류 불가):\s*(\S+)", message
                )
                if found:
                    code = "upload" if found[1].startswith("올림") else "failed"
                    counters[(phase, code)] += 1
                    events.setdefault(found[2], {}).setdefault(phase, set()).add(
                        code + "-" + when.strftime("%H%M")
                    )
        print("CHECK events", dict(counters))
    except ClientError as e:
        print("CHECK events unavailable", e.response["Error"]["Code"])
    if len(rows) > 100:
        print("CHECK note too many candidates")
        return
    db = boto3.Session(region_name=tb.REGION).resource("dynamodb")
    cars, refs = db.Table(tb.CARS), db.Table(tb.REFS)

    def current(car):
        item = cars.get_item(
            Key={"carNumber": car["carNumber"]},
            ConsistentRead=True,
            ProjectionExpression="isActive,detailPageNum,#d.modelYear,#d.presentationNumber,#d.sellingDealer,#d.tradeType,#d.sourceKey",
            ExpressionAttributeNames={"#d": "detail"},
        ).get("Item", {})
        return (
            item.get("isActive")
            and item.get("detailPageNum") == car["detailPageNum"]
            and item.get("detail") == car.get("detail")
        )

    held = set()
    results = Counter()
    grouped = Counter()
    with requests.Session() as session:
        for part, site, car in rows:
            if tb.stopped(cars):
                print("CHECK control stopped")
                break
            if site in held:
                result = "held"
            elif not current(car):
                result = "changed"
            elif not tb.acquire(refs, site):
                result = "paused"
            else:
                result = tb.read_page(
                    session, "https://" + tb.SITES[site], car, parser=classify
                )
                if result == "verified" and not current(car):
                    result = "changed"
                time.sleep(1)
            if result in (
                "restricted",
                "login",
                "identity_gate",
                "http_403",
                "http_401",
                "http_429",
                "SSLError",
                "paused",
                "ConnectTimeout",
                "ReadTimeout",
            ):
                held.add(site)
            results[result] += 1
            hist = events.get(car["carNumber"], {})
            during = ",".join(sorted(hist.get("during", []))) or "-"
            after = ",".join(sorted(hist.get("after", []))) or "-"
            assigned, uploaded = (
                clock(car.get("assignedAt")),
                clock(car.get("uploadedAt")),
            )
            status = car.get("uploadStatus", "NONE")
            if status not in (
                "NONE",
                "PENDING",
                "UPLOADING",
                "UPLOADED",
                "FAILED",
                "NEEDS_REMOVAL",
            ):
                status = "unknown"
            key = (
                result,
                "new_upload" if uploaded.isdigit() and uploaded >= "1606" else "other",
                bool(hist.get("during")),
                bool(hist.get("after")),
            )
            grouped[key] += 1
            if result != "verified" or during != "-" or key[1] == "other":
                print(
                    "CHECK source",
                    part,
                    site,
                    result,
                    status,
                    "assigned/uploaded",
                    assigned,
                    uploaded,
                    "events during/after",
                    during,
                    after,
                    flush=True,
                )
    print("CHECK source_totals", dict(results))
    for group, n in grouped.items():
        print("CHECK summary", n, *group)
