"""Run the separate customer shop directory against local Pages, D1 and R2 only."""
import base64
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

origin = "https://chakeycatch.com"
resources = Path("../src/main/resources")


def run(browser, driver):
    def read():
        for line in driver.stdout:
            if line.startswith("FIXTURE "):
                return json.loads(line[8:])
        raise RuntimeError("test driver stopped")

    def call(**values):
        driver.stdin.write(json.dumps(values)+"\n")
        driver.stdin.flush()
        return read()

    paths = read()
    errors = []

    def intercept(route):
        req = route.request
        path = urlsplit(req.url).path
        if not req.url.startswith(origin+"/"):
            errors.append("external request")
            return route.abort()
        if path in {"/assets/chakey-catch.svg", "/assets/drive/pop.svg", "/assets/chakey-ui.woff2",
                    "/assets/drive/find-mini.svg"}:
            return route.fulfill(path=str(resources/"static"/path[1:]))
        init = {"method": req.method}
        if req.method=="POST":
            init.update(headers={k:req.headers[k] for k in ("origin","content-type","idempotency-key","x-shop-version")},
                        body=req.post_data)
        result = call(path=path, init=init)
        result["body"] = base64.b64decode(result["body"])
        return route.fulfill(**result)

    page = browser.new_page(viewport={"width":1050,"height":800},locale="ko-KR")
    page.on("pageerror",lambda e:errors.append(str(e)))
    page.route("**/*",intercept)

    def capture(name):
        page.evaluate("async()=>{await document.fonts.ready;await Promise.all([...document.images].map(i=>i.decode()))}")
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
        if dest:=os.getenv("STOCK_SCREENSHOTS"):
            page.screenshot(path=str(Path(dest)/(name+".png")), full_page=True)

    for i,path in enumerate(paths):
        page.goto(origin+"/shops/")
        assert page.locator("article").count()==2
        if not i:
            capture("shops")
        page.locator("article a[href='"+path+"']").click()
        page.locator("#contact").wait_for()
        capture("shop-detail" if not i else "shop-mobile")
        page.locator("#contact").fill("visitor@example.test")
        page.locator("#message").fill("구매 가능한가요?")
        page.get_by_role("button",name="상담 요청하기").click()
        page.get_by_text("상담을 접수했습니다.",exact=False).wait_for()
        page.set_viewport_size({"width":390,"height":840})
    a,b,dealer=call(check=True)
    assert a==dealer==[paths[0].split("/")[2]] and b==[paths[1].split("/")[2]]
    for i,path in enumerate(paths):
        assert call(sold=i)
        assert page.goto(origin+path).status==404
        assert page.goto(origin+"/shops/").status==(200 if i==0 else 404)
        assert page.locator("article").count()==1-i
    assert not errors,errors
    print("PASS desktop and mobile shop pages, two customer forms, assigned dealer, two closed listings")


with TemporaryDirectory() as tmp, sync_playwright() as pw:
    browser=pw.chromium.launch(channel="chromium",headless=True,args=["--host-resolver-rules=MAP * ~NOTFOUND"])
    # Use the same sample tile sheet as the stock portal test.
    page=browser.new_page()
    source=base64.b64encode((resources/"sample/vehicles.webp").read_bytes()).decode()
    for i in range(2):
        tile=page.evaluate("""async ([src,i])=>{
          const bmp=await createImageBitmap(new Blob([Uint8Array.from(atob(src),c=>c.charCodeAt(0))],{type:"image/webp"}));
          const canvas=document.createElement("canvas");
          canvas.width=bmp.width/2;canvas.height=bmp.height/2;
          canvas.getContext("2d").drawImage(bmp,-i*canvas.width,0);
          return canvas.toDataURL("image/webp",0.9).split(",")[1];
        }""",[source,i])
        (Path(tmp)/f"{i}.webp").write_bytes(base64.b64decode(tile))
    page.close()
    with subprocess.Popen(["node","test/shop-driver.ts"],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,
                          env={**os.environ,"SHOP_SAMPLE_DIR":tmp}) as driver:
        try:
            run(browser,driver)
        finally:
            driver.stdin.close()
            browser.close()
