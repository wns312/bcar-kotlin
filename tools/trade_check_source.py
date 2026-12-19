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


