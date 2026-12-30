import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { migrate } from "./migrate.ts";
import { adminOrigin as admin, customerOrigin as site } from "../src/http.ts";

const issuer = "https://test-account.cloudflareaccess.com";
const adminPath = "/api/admin/dealerships";
const account = "/partner/account";
const team = "/api/partner/team";
const release = "a".repeat(64);
const reason = "서류 대조";
export const ownerForm = { action: "apply", directOnly: true, shopName: "용인 테스트", applicant: "대표", businessNo: "123-45-67890",
  region: "41461", authority: "용인시", registration: "제 123호" };
export const evidence = { businessRef: "biz-1", registrationRef: "lic-2", identityRef: "rep-3" };
export const nextSecond = () => new Promise(resolve => setTimeout(resolve, 1050 - Date.now() % 1000));

export async function portalFixture(t,market=false) {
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
      GEO_INBOX_ENABLED:"true", ...(market ? {GEO_SHOP_MARKET_ENABLED:"true"} : {}),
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
    jwt?: string; origin?: string; session?: string; method?: string; host?: string; membership?: string
  } = {}) {
    const host = opts.host ?? (path.startsWith("/api/admin/") || path.startsWith("/admin/") ? admin : site);
    const token = opts.jwt ?? (name === "root" ? adminJWT : await sign(name));
    const response = await app.dispatchFetch(host + path, {
      method: opts.method ?? (data ? "POST" : "GET"), redirect: "manual",
      headers: { "Content-Type": "application/json", "X-Chakey-Request": "partner", Origin: opts.origin ?? host,
        ...(opts.membership ? {"X-Chakey-Membership":opts.membership} : {}),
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
  return {app,db,bucket,call,ok,sign,cookies,decide,login};
}

export async function shopsFixture(t,market=false) {
  const fixture = await portalFixture(t,market);
  const {ok, call, decide, login} = fixture;
  const a = await ok(call("alice",account,{...ownerForm,shopName:"용인 한길자동차"}),201);
  const b = await ok(call("bob",account,{...ownerForm,shopName:"안산 새봄모터스",authority:"안산시",
    businessNo:"2345678901",region:"41271"}),201);
  await ok(decide(a,"approve",evidence));
  await ok(decide(b,"approve",evidence));
  await nextSecond();
  await ok(login("alice",a));
  await ok(login("bob",b));
  const invite = await ok(call("alice",team,{action:"invite",email:"dealer@example.test"}),201);
  await nextSecond();
  const accepted = await ok(call("dealer",account,{action:"accept",id:invite.id,version:invite.version,applicant:"한지민"}));
  const dealer = await ok(decide(accepted,"approve",{identityRef:"verified"}));
  await nextSecond();
  await ok(login("dealer",dealer));
  const shopA = (await ok(call("alice","/api/partner/me"))).dealershipId;
  const shopB = (await ok(call("bob","/api/partner/me"))).dealershipId;
  async function submit(name, plate, priceManwon=1200) {
    const extension = "/api/partner/inventory/carmodoo";
    const me = await ok(call(name,extension));
    const row = { membershipId:me.membershipId, ownerAgencyKey:name==="bob"?"AS-002":"YI-001",
      plate, priceManwon, externalId:"CM-"+plate.slice(-4), presentation:"제시-"+plate.slice(-4),
      trade:"direct", confirmed:true };
    const {previousPrice,...plan} = await ok(call(name,extension,{action:"preview",...row}));
    return ok(call(name,extension,{...row,...plan,requestId:crypto.randomUUID()}));
  }
  return {...fixture,shopA,shopB,a,b,dealer,submit};
}
