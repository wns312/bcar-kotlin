"""Offline tests of an unpacked MV3 extension in Chromium. Never uses a live profile."""
from pathlib import Path
import json
import os
import shutil
import tempfile
from playwright.sync_api import sync_playwright

APP = Path(__file__).resolve().parents[1] / "app"
SITE = "https://chakeycatch.com"
PORTAL = SITE + "/partner/"
API = SITE + "/api/partner/inventory/carmodoo"
SOURCE = "https://carmodoo.co.kr/"
LIST = """<meta charset="UTF-8">
<table><tr><th>차량번호</th><th>매물번호</th><th>제시번호</th><th>보유상사코드</th>
<th>가격(만원)</th><th>상사명</th><th>매매구분</th><th>판매상태</th><th>비고</th><th>차명</th><th>연식</th><th>주행거리</th><th>연료</th></tr>
<tr><td>00 가 1234</td><td>car-1</td><td>제시-1</td><td>A</td><td>1,250</td><td>예시</td><td>직접매도</td><td>판매중</td><td>PRIVATE</td><td>현대 아반떼 1.6</td><td>2022년식</td><td>38,200 km</td><td>가솔린</td></tr>
<tr><td>00가1235</td><td>car-2</td><td>제시-2</td><td>A</td><td>2,100</td><td>예시</td><td>직접매도</td><td>판매중</td><td></td><td></td><td></td><td></td><td></td></tr>
<tr><td>00가1236</td><td>car-3</td><td>제시-3</td><td>A</td><td>900</td><td>예시</td><td>매매알선</td><td>판매중</td><td></td><td></td><td></td><td></td><td></td></tr>
<tr><td>00가1237</td><td>car-4</td><td>제시-4</td><td>A</td><td>900</td><td>예시</td><td>직접매도</td><td>예약</td><td></td><td></td><td></td><td></td><td></td></tr>
<tr><td>00가1238</td><td>car-5</td><td>제시-5</td><td>B</td><td>900</td><td>타사</td><td>직접매도</td><td>판매중</td><td></td><td></td><td></td><td></td><td></td></tr>
<tr hidden><td>00가1239</td><td>car-6</td><td>제시-6</td><td>A</td><td>900</td><td>예시</td><td>직접매도</td><td>판매중</td><td></td><td></td><td></td><td></td><td></td></tr>
</table>"""
DETAIL = """<meta charset="UTF-8"><table>
<tr><th>차량번호</th><td>00나2000</td><th>보유상사코드</th><td>A</td></tr>
<tr><th>매물번호</th><td>car-7</td><th>판매가</th><td>12,500,000원</td></tr>
<tr><th>딜러명</th><td>PRIVATE</td><th>c_dNo</th><td>PRIVATE</td></tr></table>"""
CARDS = """<meta charset="UTF-8"><article><span class=c_carNum>00라3000</span>
<span class=c_no>ID-3</span><span class=showPrice>1200</span>
<span class=d_hp>PRIVATE</span><span class=s_name>예시</span></article>
<article><span class=c_carNum>00라3001</span><span class=showPrice>월 30만원</span></article>
<article><span class=c_carNum>00라3002</span><span>광고 미동의</span></article>"""


def run(app, profile):
    calls = []
    unmatched = []
    response_lost = False

    def mock(route):
        nonlocal response_lost
        req = route.request
        if req.url.startswith("chrome-extension://"):
            return route.continue_()
        if req.url == API:
            body = req.post_data_json if req.method == "POST" else None
            calls.append((body, req.headers.get("origin"), req.headers.get("x-chakey-request")))
            if not body:
                return route.fulfill(json={"shopName": "예시", "membershipId": "test", "role": "owner",
                                           "linked": True, "configured": True})
            if body["action"] == "preview":
                return route.fulfill(json={"action": "register", "bindingId": "id", "listingId": None,
                                           "version": 0, "previousPrice": None})
            if not response_lost:
                response_lost = True
                return route.abort()
            return route.fulfill(json={"listingId": "synthetic", "version": 1, "state": "pending", "replayed": True})
        if req.url == PORTAL:
            return route.fulfill(content_type="text/html", body="<main>Test portal</main>")
        if req.url.startswith(SOURCE) and req.resource_type == "document":
            content = {SOURCE: LIST, SOURCE+"detail": DETAIL, SOURCE+"cards": CARDS,
                       SOURCE+"member/login.html": LIST, SOURCE+"login": "<input type=password>"+LIST}
            if req.url in content:
                return route.fulfill(content_type="text/html", body=content[req.url])
        unmatched.append(req.resource_type)
        return route.abort()

    with sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(
            profile, headless=True, channel="chromium", executable_path=os.environ.get("CHROMIUM"),
            args=[f"--disable-extensions-except={app}", f"--load-extension={app}",
                  "--host-resolver-rules=MAP * ~NOTFOUND", "--disable-background-networking"],
            viewport={"width": 1280, "height": 850})
        ctx.set_default_timeout(20000)
        ctx.route("**/*", mock)
        worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
        base = worker.url.rsplit("/", 1)[0] + "/review.html#"
        source = ctx.new_page()
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(error.name))

        def review(path):
            source.goto(SOURCE+path)
            tab_id = worker.evaluate("async () => (await chrome.tabs.query({url:'https://carmodoo.co.kr/*'}))[0].id")
            page.goto("about:blank")
            page.goto(base+str(tab_id))
            page.locator("#workspace:not([hidden]), #guide:not([hidden])").wait_for()

        def screenshot(name):
            if dest := os.environ.get("EXT_SCREENSHOTS"):
                page.screenshot(path=str(Path(dest) / (name+".png")), full_page=True)

        page.goto(base+"demo")
        page.locator("#workspace").wait_for()
        for plate in ["00가1001", "00나1002", "00다1003"]:
            page.get_by_label(plate + " 선택").check()
        page.locator("#consent").check()
        screenshot("review")
        page.locator("#next").click()
        page.get_by_text("변경할 재고").wait_for()
        assert all(label in page.locator("#rows").inner_text() for label in ("신규 등록", "재고 갱신", "가격 변경"))
        assert page.locator("#next").is_disabled()
        page.locator("#consent").check()
        screenshot("preview")
        page.locator("#next").click()
        page.get_by_text("연습 완료").first.wait_for()
        assert not calls
        for path in ["member/login.html", "login"]:
            review(path)
            assert page.locator("#guide").is_visible()
        review("detail")
        assert "1,250만 원" in page.locator("#rows").inner_text()
        assert page.get_by_label("00나2000 제시번호").input_value() == ""
        review("cards")
        assert page.get_by_label("00라3000 만원 단위").input_value() == ""
        assert page.get_by_label("00라3001 선택").is_disabled()
        assert page.get_by_label("00라3002 선택").is_disabled()
        review("")
        assert page.locator("#rows tr").count() == 5
        assert page.get_by_label("00가1236 선택").is_disabled() and page.get_by_label("00가1237 선택").is_disabled()
        page.locator("#connect").click()
        page.get_by_text("상사 전용 탭에서", exact=False).wait_for()
        assert not calls
        portal = ctx.new_page()
        portal.goto(PORTAL)
        page.bring_to_front()
        page.locator("#connect").click()
        page.get_by_text("카모두 연결 확인 완료",exact=False).wait_for()
        assert page.get_by_label("00가1238 선택").is_disabled()
        page.get_by_label("00가1234 선택").check()
        assert page.locator("#next").is_disabled()
        page.locator("#consent").check()
        assert len(calls) == 1 and calls[0][0] is None
        page.locator("#next").click()
        page.get_by_text("변경할 재고").wait_for()
        assert "현대 아반떼 1.6" in page.locator("#rows").inner_text()
        assert len(calls) == 2
        body, origin, header = calls[1]
        assert origin == SITE and header == "partner"
        assert body == {"action":"preview","membershipId":"test","plate":"00가1234","ownerAgencyKey":"A",
                        "presentation":"제시-1","externalId":"car-1","priceManwon":1250,"trade":"direct","confirmed":True}
        assert page.locator("#next").is_disabled()
        page.locator("#consent").check()
        page.locator("#next").click()
        page.get_by_text("응답 미확인 1대 재시도").wait_for()
        assert len(calls) == 3
        page.locator("#next").click()
        page.get_by_text("이미 접수됨").wait_for()
        assert len(calls) == 4 and calls[2] == calls[3] and calls[2][0]["action"] == "register"
        assert calls[2][0]["vehicle"] == dict(modelName="현대 아반떼 1.6",modelYear=2022,mileageKm=38200,fuel="가솔린")
        assert not unmatched and not errors, (unmatched, errors)
        ctx.close()
        print("PASS Chromium MV3: isolated capture, local demo, portal origin, selected payload, explicit retry")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        # Headless Chrome cannot click an extension's toolbar icon to issue activeTab.
        # Grant only the offline fixture host in a throwaway build, never in the ZIP.
        app = shutil.copytree(APP, Path(tmp) / "app")
        manifest_path = app / "manifest.json"
        manifest = json.loads(manifest_path.read_text())
        assert manifest["host_permissions"] == ["https://chakeycatch.com/*"]
        manifest["host_permissions"].append(SOURCE + "*")
        manifest_path.write_text(json.dumps(manifest))
        run(app, Path(tmp) / "profile")
