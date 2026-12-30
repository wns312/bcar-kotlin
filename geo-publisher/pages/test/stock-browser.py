"""Exercise both stock portals with local Pages, D1 and R2, with no external network."""
import json
import os
from pathlib import Path
import subprocess
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

STATIC = Path("../src/main/resources/static")
SITE = "https://chakeycatch.com"
ADMIN = "https://admin.chakeycatch.com"
ASSETS = {"/styles.css","/assets/chakey-ui.woff2","/assets/chakey-symbol.svg",
          "/assets/chakey-catch.svg","/assets/drive/key-mini.svg"}


def scenario(driver, browser):
    errors = []

    def receive():
        for line in driver.stdout:
            if line.startswith("FIXTURE "):
                return json.loads(line[8:])
        raise RuntimeError("Pages fixture stopped")

    shops = receive()

    def user(name, width):
        host = ADMIN if name == "root" else SITE
        context = browser.new_context(viewport={"width": width, "height": 970}, locale="ko-KR", timezone_id="Asia/Seoul")

        def intercept(route):
            req = route.request
            parsed = urlsplit(req.url)
            if not req.url.startswith(host+"/"):
                errors.append("external request")
                return route.abort()
            if parsed.path in ASSETS:
                return route.fulfill(path=str(STATIC / parsed.path[1:]))
            payload = dict(name=name, path=req.url[len(host):], host=host,
                           membership=req.headers.get("x-chakey-membership"), origin=req.headers.get("origin"))
            if req.method == "POST":
                assert req.headers.get("origin") == host
                assert req.headers.get("x-chakey-request") == "partner"
                assert req.headers.get("content-type") == "application/json"
                payload["body"] = req.post_data_json
            driver.stdin.write(json.dumps(payload)+"\n")
            driver.stdin.flush()
            result = receive()
            if result["status"] >= 400:
                errors.append((name,parsed.path,result["status"]))
            return route.fulfill(**result)

        context.route("**/*",intercept)
        page = context.new_page()
        page.set_default_timeout(12000)
        page.on("pageerror",lambda error:errors.append(error.message[:180]))
        page.goto(host+("/admin/dealerships/" if name=="root" else "/partner/"))
        page.locator("#stockTab").click()
        page.locator(".stock-search").wait_for()
        return page

    def button(parent,label):
        parent.get_by_role("button",name=label,exact=True).click()

    def confirm(page, **fields):
        page.locator("#confirm").wait_for()
        for name,value in fields.items():
            field = page.locator("#fields [name="+name+"]")
            if field.evaluate("el=>el.tagName")=="SELECT":
                field.select_option(value)
            else:
                field.fill(value)
        for check in page.locator("#fields input[type=checkbox]").all():
            check.check()
        page.locator("#submit").click()
        page.locator("#confirm").wait_for(state="hidden")
        page.locator("#notice").filter(has_text="변경 사항을 저장했습니다.").wait_for()
        assert not errors,errors

    def reload(page):
        button(page,"새로고침")
        page.locator(".stock-search").wait_for()
        page.locator("#reload:enabled").wait_for()

    def vehicle(page,plate):
        return page.locator("article.vehicle").filter(has_text=plate)

    def snapshot(page,name):
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
        if dest:=os.getenv("STOCK_SCREENSHOTS"):
            page.screenshot(path=str(Path(dest)/(name+".png")),full_page=True)

    def choose(shop_id):
        admin.get_by_label("상사 선택").select_option(shop_id)
        admin.locator("#reload:enabled").wait_for()

    try:
        admin = user("root",1280)
        for name,code in [("shopA","YI-001"),("shopB","AS-002")]:
            choose(shops[name])
            button(admin,"상사 코드 연결")
            confirm(admin,externalAgency=code,contactRef="contact-1",evidenceRef="proof-1",expiry="2099-01-01")
            admin.locator(".linkline").get_by_text(code,exact=False).wait_for()
        alice = user("alice",390)
        bob = user("bob",1280)
        dealer = user("dealer",430)
        a,b,c = "00가1001","00나2002","00다3003"
        for page,code,plate,amount in [(alice,"YI-001",a,1280),(bob,"AS-002",b,2400),(alice,"YI-001",c,1750)]:
            button(page,"매물 등록")
            confirm(page,externalAgency=code,externalId="CM-"+plate[-4:],presentation="제시-"+plate[-4:],
                    plate=plate,priceManwon=str(amount))
            vehicle(page,plate).wait_for()
        assert vehicle(alice,b).count()==vehicle(bob,a).count()==0
        assert vehicle(dealer,a).count()==0
        button(vehicle(alice,a),"담당 변경")
        choice = alice.locator("#fields select option").first.get_attribute("value")
        confirm(alice,assignedId=choice)
        reload(dealer)
        vehicle(dealer,a).wait_for()
        assert vehicle(dealer,c).count()==0
        assert not dealer.get_by_role("button",name="담당 변경").count()
        choose("")
        vehicle(admin,c).get_by_text("수원 매물 중복",exact=False).wait_for()
        assert vehicle(admin,c).get_by_role("button",name="공개 승인").count()==0
        button(vehicle(admin,c),"반려")
        confirm(admin,reason="duplicate")
        snapshot(admin,"review")
        reload(alice)
        vehicle(alice,c).get_by_text("반려 사유",exact=False).wait_for()
        for plate,key in [(a,"a"),(b,"b")]:
            button(vehicle(admin,plate),"공개 승인")
            confirm(admin,vehicleKey=key*64,ownershipRef="owned-1",rightsRef="rights-1")
            vehicle(admin,plate).get_by_text("공개 가능",exact=True).wait_for()
        reload(alice)
        snapshot(alice,"partner")
        for width in [320,360,390,430,768,1024,1440]:
            alice.set_viewport_size({"width":width,"height":900})
            assert alice.evaluate("document.documentElement.scrollWidth<=innerWidth"),width
        reload(dealer)
        button(vehicle(dealer,a),"광고 중지")
        confirm(dealer)
        vehicle(dealer,a).get_by_text("광고 중지",exact=True).wait_for()
        button(vehicle(dealer,a),"광고 재개 신청")
        confirm(dealer)
        button(vehicle(dealer,a),"가격 변경")
        confirm(dealer,priceManwon="1200")
        button(vehicle(dealer,a),"재고 갱신")
        confirm(dealer)
        reload(admin)
        button(vehicle(admin,a),"공개 승인")
        confirm(admin,vehicleKey="a"*64,ownershipRef="owned-2",rightsRef="rights-2")
        button(vehicle(admin,b),"강제 중지")
        confirm(admin,reasonRef="verification-1")
        button(vehicle(admin,b),"재검수 전환")
        confirm(admin,reasonRef="verification-2")
        button(vehicle(admin,b),"공개 승인")
        confirm(admin,vehicleKey="b"*64,ownershipRef="owned-3",rightsRef="rights-3")
        reload(bob)
        button(vehicle(bob,b),"예약 처리")
        confirm(bob)
        reload(dealer)
        for page,plate in [(dealer,a),(bob,b)]:
            button(vehicle(page,plate),"판매 완료")
            confirm(page)
            target = vehicle(page,plate)
            target.get_by_text("판매 완료",exact=True).wait_for()
            assert target.get_by_role("button",name="재고 갱신").count()==0
            target.locator("summary").click()
            target.locator("details").get_by_text("등록 신청",exact=False).wait_for()
        reload(admin)
        admin.locator(".stock-counts button").filter(has_text="판매 완료").click()
        admin.get_by_role("heading",name="판매 완료 2대").wait_for()
        snapshot(admin,"sold")
        reload(alice)
        button(vehicle(alice,c),"반환")
        confirm(alice)
        vehicle(alice,c).get_by_text("반환",exact=True).wait_for()
        assert not errors,errors
        print("PASS two shops, dealer and reviewer UI: binding, registration, scope, assignment, duplicate hold,"
              " approval, pause, resume, price, renewal, forced stop, reserve, sale, return, timeline, 7 widths")
    except Exception:
        print("Fixture errors:",errors)
        for ctx in browser.contexts:
            for page in ctx.pages:
                print(page.locator("#notice, #problem").all_inner_texts())
        raise


if __name__=="__main__":
    with subprocess.Popen(["node","test/portal-driver.ts"],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True) as driver:
        try:
            with sync_playwright() as pw:
                browser=pw.chromium.launch(channel="chromium",executable_path=os.environ.get("CHROMIUM"),headless=True,
                    args=["--host-resolver-rules=MAP * ~NOTFOUND","--disable-background-networking"])
                scenario(driver,browser)
                browser.close()
        finally:
            driver.stdin.close()
