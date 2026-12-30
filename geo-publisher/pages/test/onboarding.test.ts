import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { onboardingEnabled } from "../src/onboarding/shared.ts";
import { partner } from "../src/partner.ts";
import { migrate } from "./migrate.ts";
import { adminOrigin as admin, customerOrigin as site } from "../src/http.ts";

const issuer = "https://test-account.cloudflareaccess.com";
const adminPath = "/api/admin/dealerships";
const account = "/partner/account";
const team = "/api/partner/team";
const release = "a".repeat(64);
const reason = "서류 대조";
const ownerForm = { action: "apply", directOnly: true, shopName: "용인 테스트", applicant: "대표", businessNo: "123-45-67890",
  region: "41461", authority: "용인시", registration: "제 123호" };
const evidence = { businessRef: "biz-1", registrationRef: "lic-2", identityRef: "rep-3" };
const nextSecond = () => new Promise(resolve => setTimeout(resolve, 1050 - Date.now() % 1000));

test("Pages onboarding from application through suspension, scoped invite, approval, logout and revocation", async t => {
  const dir = mkdtempSync(join(tmpdir(), "partner-onboarding-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("node", ["node_modules/wrangler/bin/wrangler.js", "pages", "functions", "build", "--outdir", dir],
    { stdio: "pipe", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: "fixture", alg: "RS256" };
  const app = new Miniflare(convertV4MiniflareOptions({
    modules: true, modulesRoot: dir, scriptPath: join(dir, "index.js"), cf: false, compatibilityDate: "2026-12-06",
    r2Buckets: { GEO_PUBLIC_BUCKET: "fixture" }, d1Databases: { GEO_DB: "00000000-0000-4000-8000-000000000057" },
    bindings: { ACCESS_TEAM_DOMAIN: issuer, ACCESS_ADMIN_EMAILS: "root@example.test", ACCESS_ADMIN_AUD: "admin",
      ACCESS_AUD: "legacy", ACCESS_PARTNER_AUD: "shops", GEO_PUBLIC_ORIGIN: "https://bcarmotors.com",
      GEO_PUBLIC_LIVE: "true", GEO_CHAKEY_MODE: "live", GEO_PARTNER_ENABLED: "true", GEO_PLATFORM_RBAC: "true",
      GEO_ONBOARDING_ENABLED: "true", GEO_ONBOARDING_RELEASE: release, GEO_INVENTORY_ENABLED: "true",
      GEO_INVENTORY_VALIDITY_MS: "3600000" },
    outboundService: request => {
      assert.equal(request.url, issuer + "/cdn-cgi/access/certs");
      return Response.json({ keys: [jwk] });
    },
  }));
  t.after(() => app.dispose());
  const db = (await app.getBindings()).GEO_DB as D1Database;
  await migrate(db);
  const bucket = await app.getR2Bucket("GEO_PUBLIC_BUCKET");
  await bucket.put("geo-public/onboarding/" + release + "/index.html", "account-portal");
  const subjects = new Map<string,string>();
  const sign = (name: string, audience: string | string[] = "shops", age = 0, address = name) => {
    if (!subjects.has(name)) subjects.set(name, crypto.randomUUID());
    return new SignJWT({ email: address + "@example.test", type: "app" }).setSubject(subjects.get(name)!)
      .setIssuedAt(Math.floor(Date.now()/1000) - age).setExpirationTime("1h").setIssuer(issuer)
      .setAudience(audience).setProtectedHeader({ alg: "RS256", kid: "fixture" }).sign(privateKey);
  };
  const adminJWT = await sign("root","admin");
  await db.prepare(readFileSync("operations/bootstrap-master.sql", "utf8")).bind(issuer, subjects.get("root")).run();
  const cookies = new Map<string,string>();
  async function call(name: string, path: string, data?: object, opts: {
    jwt?: string; origin?: string; session?: string; method?: string; host?: string
  } = {}) {
    const host = opts.host ?? (path.startsWith("/api/admin/") || path.startsWith("/admin/") ? admin : site);
    const token = opts.jwt ?? (name === "root" ? adminJWT : await sign(name));
    const response = await app.dispatchFetch(host + path, {
      method: opts.method ?? (data ? "POST" : "GET"), redirect: "manual",
      headers: { "Content-Type": "application/json", "X-Chakey-Request": "partner", Origin: opts.origin ?? host,
        "Cf-Access-Jwt-Assertion": token, Cookie: cookies.get(opts.session ?? name) ?? "" },
      body: data ? JSON.stringify(data) : undefined,
    });
    if (data?.action === "login" && response.status === 200) {
      const cookie = response.headers.get("Set-Cookie")!;
      assert.ok(cookie.includes("Secure; HttpOnly; SameSite=Strict"));
      cookies.set(name, cookie.split(";")[0]);
    }
    return response;
  }
  async function ok(req: ReturnType<typeof call>, status = 200) {
    const response = await req;
    const body = await response.json();
    assert.equal(response.status, status, body.error);
    return body;
  }
  const decide = (row, action: string, refs = {}, actor = "root") =>
    call(actor, adminPath, { action, reason, id: row.id, version: row.version, ...refs });
  const login = (actor: string, row, jwt?: string) => call(actor, account, {action:"login",id:row.id},{jwt});
  assert.equal(await (await call("root","/admin/dealerships/")).text(), "account-portal");
  assert.equal(await (await call("alice","/partner/")).text(), "account-portal");
  assert.equal((await call("root",account)).status,401);
  assert.equal((await call("alice",adminPath)).status,401);
  assert.equal((await call("alice",account,undefined,{jwt:await sign("alice",["admin","shops"])})).status,401);
  assert.equal((await call("alice",account,ownerForm,{origin:"https://elsewhere.test"})).status,403);
  assert.equal((await call("alice",account,ownerForm,{jwt:await sign("alice","shops",901)})).status,401);
  assert.equal((await call("alice",account,{...ownerForm,role:"owner"})).status,400);
  assert.equal((await call("alice",account,{...ownerForm,directOnly:false})).status,400);
  assert.equal((await call("alice",account,{...ownerForm,businessNo:"12-345-6789"})).status,400);
  assert.equal((await call("alice",account,{...ownerForm,region:"41111"})).status,400);
  const stale = await sign("alice","shops",5);
  const a = await ok(call("alice",account,ownerForm),201);
  assert.equal((await call("alice",account,ownerForm)).status,409);
  assert.equal((await login("alice",a)).status,403);
  const b = await ok(call("bob",account,{...ownerForm,shopName:"안산 테스트",authority:"안산시",
    businessNo:"2345678901",region:"41271"}),201);
  assert.equal((await ok(call("root",adminPath))).applications.length,2);
  assert.equal((await decide(a,"approve",{identityRef:"test"})).status,409);
  const approve = {action:"approve",reason,id:a.id,version:1,...evidence};
  assert.equal((await call("root",adminPath,approve,{origin:site})).status,403);
  assert.equal((await call("root",adminPath,approve,{jwt:await sign("root","admin",901)})).status,401);
  const concurrent = await Promise.all([decide(a,"approve",evidence), decide(a,"approve",evidence)]);
  assert.deepEqual(concurrent.map(r=>r.status).sort(),[200,409]);
  const active = await concurrent.find(r=>r.status===200)!.json();
  await ok(decide(b,"approve",evidence));
  assert.equal((await login("alice",a,stale)).status,401);
  assert.equal((await login("bob",a)).status,403);
  assert.equal((await login("alice",a,await sign("someone","shops",0,"alice"))).status,403);
  const duplicate = await ok(call("charlie",account,ownerForm),201);
  assert.equal((await decide(duplicate,"approve",evidence)).status,409);
  await ok(decide(duplicate,"reject"));
  assert.equal(await db.prepare("SELECT count(*) n FROM dealerships").first("n"),2);
  await nextSecond();
  await ok(login("alice",a)); await ok(login("bob",b));
  const offEnv = {
    GEO_DB:db, GEO_CHAKEY_MODE:"live", GEO_PUBLIC_ORIGIN:"https://bcarmotors.com", GEO_PUBLIC_LIVE:"true",
    GEO_PUBLIC_BUCKET:bucket, GEO_PLATFORM_RBAC:"true", GEO_PARTNER_ENABLED:"true", ACCESS_ADMIN_AUD:"admin",
  };
  assert.ok(!onboardingEnabled({...offEnv, GEO_ONBOARDING_ENABLED:"true",ACCESS_PARTNER_AUD:"admin"}));
  const noAccess = new Request(site+"/api/partner/me",{headers:{Cookie:cookies.get("alice")!}});
  assert.equal((await partner(noAccess,offEnv)).status,404);
  const temp = await ok(call("alice",team,{action:"invite",email:"temp@example.test"}),201);
  await ok(call("alice",team,{action:"cancel",id:temp.id,version:1,reason}));
  assert.equal((await ok(call("temp",account))).applications.length,0);
  assert.equal((await call("bob",team,undefined,{session:"alice"})).status,401);
  assert.equal((await call("alice",team,{action:"invite",email:"alice@example.test"})).status,409);
  const invite = await ok(call("alice",team,{ action:"invite",email:"DEALER@example.test" }),201);
  const accept = {action:"accept",id:invite.id,version:invite.version,applicant:"딜러"};
  assert.equal((await ok(call("bob",team))).dealers.length,0);
  assert.equal((await call("bob",team,{action:"cancel",id:invite.id,version:1,reason})).status,409);
  assert.equal((await call("bob",account,accept)).status,409);
  assert.equal((await call("dealer",account,accept,{jwt:await sign("dealer","shops",30)})).status,409);
  await nextSecond();
  const accepted = await ok(call("dealer",account,accept));
  assert.equal((await call("dealer",account,accept)).status,409);
  assert.equal((await login("dealer",accepted)).status,403);
  const dealer = await ok(decide(accepted,"approve",{identityRef:"dealer-checked"}));
  await nextSecond();
  await ok(login("dealer",dealer));
  assert.equal((await call("dealer",team)).status,403);
  const grant = "/api/partner/dealers/"+dealer.id+"/manager-grants";
  await ok(call("alice",grant,{}),201);
  assert.equal((await ok(call("dealer","/api/partner/me"))).canManage,true);
  assert.equal((await call("dealer",team,{action:"invite",email:"z@example.test"})).status,403);
  assert.equal((await ok(call("alice",team))).dealers.length,1);
  assert.equal((await ok(call("dealer","/api/partner/inventory"))).rows.length,0);
  const extension = "/api/partner/inventory/carmodoo";
  const me = await ok(call("dealer", extension));
  assert.deepEqual(me, { membershipId: dealer.id, shopName: ownerForm.shopName, role: "dealer",
    linked: false, configured: true });
  const bind = { action:"bind", source:"carmodoo", bindingId:"binding-A", externalAgency:"agency-A",
    dealershipId:(await ok(call("alice","/api/partner/me"))).dealershipId,
    contactRef:"verified-phone", evidenceRef:"verified-rights", expiresMs: Date.now()+3600000 };
  const stock = { membershipId: me.membershipId, ownerAgencyKey:"agency-A", plate:"00가0001",
    externalId:"source-1", presentation:"제시-1", priceManwon:1200, trade:"direct", confirmed:true };
  const preview = { ...stock, action:"preview" };
  assert.equal((await call("dealer",extension,preview)).status,409);
  await ok(call("root","/api/admin/inventory",bind));
  assert.deepEqual(await ok(call("dealer",extension)),{ ...me, linked:true });
  assert.equal((await call("bob",extension,preview)).status,403);
  assert.equal((await call("dealer",extension,preview,{origin:"https://carmodoo.co.kr"})).status,403);
  assert.equal((await call("dealer",extension,preview,{session:"alice"})).status,401);
  assert.equal((await call("dealer",extension,{...preview,ownerAgencyKey:"agency-B"})).status,409);
  for (const extra of [{ trade:"brokerage" },{ confirmed:false },{ priceManwon:0 },{ assignedId:a.id },
    { action:"approve" },{ plate:"invalid" }]) {
    assert.equal((await call("dealer",extension,{...preview,...extra})).status,400);
  }
  const prepare = async (data = stock) => {
    const { previousPrice, ...plan } = await ok(call("dealer",extension,{ ...data, action:"preview" }));
    return { ...data, ...plan, requestId:crypto.randomUUID() };
  };
  const registration = await prepare();
  assert.equal(registration.action,"register");
  assert.equal(await db.prepare("SELECT COUNT(*) n FROM inventory_events").first("n"),0);
  const inserted = await ok(call("dealer",extension,registration));
  assert.equal(inserted.state,"pending");
  assert.equal((await ok(call("dealer",extension,registration))).replayed,true);
  assert.equal((await ok(call("dealer","/api/partner/listings"))).listings[0].assignedId,dealer.id);
  assert.equal((await ok(call("bob","/api/partner/inventory"))).rows.length,0);
  assert.equal((await call("bob",extension,{...registration,membershipId:b.id})).status,409);
  for (const extra of [{plate:"00가0002"},{presentation:"다른-2"},{externalId:"source-2"}]) {
    assert.equal((await call("dealer",extension,{...preview,...extra})).status,409);
  }
  const renewal = await prepare();
  assert.equal(renewal.action,"renew");
  const price = await prepare({...stock,priceManwon:1400});
  assert.equal(price.action,"price");
  assert.equal((await call("dealer",extension,{...price,action:"renew"})).status,409);
  await ok(call("dealer",extension,price));
  assert.equal((await ok(call("dealer",extension,price))).replayed,true);
  assert.equal((await call("dealer",extension,renewal)).status,409);
  const renew = await prepare({...stock,priceManwon:1400});
  const updated = await ok(call("dealer",extension,renew));
  assert.equal(updated.version,3);
  assert.equal((await ok(call("dealer",extension,renew))).replayed,true);
  assert.equal(await db.prepare("SELECT COUNT(*) n FROM inventory_events").first("n"),3);
  assert.equal(await db.prepare("SELECT COUNT(*) n FROM inventory_public").first("n"),0);
  await ok(call("dealer","/api/partner/inventory",{action:"reserve",listingId:updated.listingId,
    version:updated.version,requestId:crypto.randomUUID()}));
  assert.equal((await call("dealer",extension,preview)).status,409);
  await ok(call("root","/api/admin/inventory",{action:"revoke",bindingId:bind.bindingId}));
  assert.equal((await ok(call("dealer",extension))).linked,false);
  assert.equal((await call("dealer",extension,registration)).status,409);
  const suspended = await ok(decide(active,"suspend"));
  for (const name of ["alice","dealer"]) for (const endpoint of ["inventory","inventory/carmodoo","consultations"]) {
    assert.equal((await call(name,"/api/partner/"+endpoint)).status,401);
  }
  await ok(call("bob","/api/partner/me"));
  await ok(decide(suspended,"restore"));
  assert.equal((await call("dealer","/api/partner/me")).status,401);
  await nextSecond();
  await ok(login("dealer",dealer)); await ok(login("alice",a));
  assert.equal((await ok(call("dealer","/api/partner/me"))).canManage,false);
  const off = await ok(decide(dealer,"suspend"));
  assert.equal((await call("dealer","/api/partner/me")).status,401);
  const restored = await ok(decide(off,"restore"));
  await ok(call("alice",team,{action:"end",id:dealer.id,version:restored.version,reason}));
  assert.equal((await login("dealer",dealer)).status,403);
  assert.deepEqual((await ok(call("root",adminPath+"?history="+dealer.id))).history.map(r=>r.state),
    ["ended","active","suspended","active","pending","invited"]);
  await assert.rejects(db.prepare("DELETE FROM partner_application_history").run(),/immutable_history/);
  await ok(call("alice",account,{action:"logout"}));
  assert.equal((await call("alice",team)).status,401);
  assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results,[]);
});
