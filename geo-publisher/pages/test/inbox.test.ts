import { migrate } from "./migrate.ts";
import { issuePartnerSession } from "../src/partner-access.ts";
import { indexNowKey } from "../src/indexnow.ts";
import { stripTypeScriptTypes } from "node:module";
import { gunzipSync } from "node:zlib";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const issuer = "https://bcar-test.cloudflareaccess.com";
const application = "bcar-test-only";
const adminEmail = "admin@example.test";
const host = "https://geo.example.test";
const listing = "test001";
const otherListing = "test002";
const unlisted = "hidden1";
const temporary = mkdtempSync(join(tmpdir(), "bcar-geo-pages-test-"));
const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
const publicJwk = { ...(await exportJWK(publicKey)), kid: "bcar-test", alg: "RS256" };
const { privateKey: wrongKey } = await generateKeyPair("RS256");
let publicListings = [listing, otherListing];
let runtime: Miniflare;
let db: D1Database;

before(async () => {
  execFileSync("node", ["node_modules/wrangler/bin/wrangler.js", "pages", "functions", "build", "--outdir", temporary], {
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    stdio: "pipe"
  });
  runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    modulesRoot: temporary,
    cf: false,
    scriptPath: join(temporary, "index.js"),
    compatibilityDate: "2026-12-06",
    d1Databases: {
      GEO_DB: "00000000-0000-4000-8000-000000000001",
      LEGACY_DB: "00000000-0000-4000-8000-000000000004",
    },
    bindings: {
      ACCESS_TEAM_DOMAIN: issuer,
      ACCESS_AUD: application,
      ACCESS_ADMIN_EMAILS: adminEmail,
      GEO_INBOX_ENABLED: "true",
      GEO_EVENTS_ENABLED: "true",
      GEO_PUBLIC_ORIGIN: host,
    },
    outboundService: (request) => {
      assert.equal(request.url, issuer + "/cdn-cgi/access/certs");
      return Response.json({ keys: [publicJwk] });
    },
    serviceBindings: {
      ASSETS: (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/_geo-listings.json") return Response.json(publicListings);
        if (path === "/admin/" || path === "/admin/index.html") return new Response("admin test page");
        return new Response("fixture not found", { status: 404 });
      },
    },
  }));
  db = (await runtime.getBindings<{ GEO_DB: typeof db }>()).GEO_DB;
  await migrate(db);
});

after(async () => {
  await runtime?.dispose();
  rmSync(temporary, { recursive: true, force: true });
});

function jwt(email = adminEmail, audience = application, expires = "5m", key = privateKey) {
  return new SignJWT({ email, type: "app" })
    .setProtectedHeader({ alg: "RS256", kid: "bcar-test" })
    .setIssuedAt().setExpirationTime(expires).setSubject("local-test-user").setIssuer(issuer).setAudience(audience)
    .sign(key);
}

function post(path: string, body: unknown, key?: string, origin = host) {
  const headers = new Headers({ "Content-Type": "application/json", Origin: origin });
  if (key) headers.set("Idempotency-Key", key);
  return runtime.dispatchFetch(host + path, { method: "POST", headers, body: JSON.stringify(body) });
}

const inquiry = { listingId: listing, contact: "reply@example.test", message: "가상의 구매 문의입니다." };
const validEvent = { name: "listing_view", page: "detail", version: 1, listingId: listing };

function productionRuntime(split = false, origin = host, mode = "", overrides: Record<string, string> = {}) {
  const crawler = stripTypeScriptTypes(readFileSync("crawler-worker.ts", "utf8"));
  const options = split ? {
    scriptPath: undefined,
    modules: [
      { type: "ESModule", path: join(temporary, "index.js"),
        contents: readFileSync(join(temporary, "index.js"), "utf8") + '\nexport { TestLog } from "./crawler.js";' },
      { type: "ESModule", path: join(temporary, "crawler.js"), contents: crawler + `
        export class TestLog extends CrawlerLog {
          async at(time, agent = null, listingId = null) {
            const real = Date.now;
            Date.now = () => time;
            try {
              if (agent) await this.record(agent, listingId ? "detail" : "home", listingId);
              else await this.alarm();
            } finally { Date.now = real; await this.ctx.storage.deleteAlarm(); }
          }
          async archive() {
            const real = Date.now;
            Date.now = () => real() + 900000;
            try { await this.alarm(); } finally { Date.now = real; }
          }
        }` },
    ],
    durableObjects: { GEO_CRAWLERS: { className: "TestLog", useSQLite: true } },
    r2Buckets: { GEO_PUBLIC_BUCKET: "test-public-geo", ARCHIVE: "private" },
  } : {};
  return new Miniflare(convertV4MiniflareOptions({
    modules: true, modulesRoot: temporary, scriptPath: join(temporary, "index.js"),
    cf: false, compatibilityDate: "2026-12-06",
    r2Buckets: { GEO_PUBLIC_BUCKET: "test-public-geo" },
    d1Databases: { GEO_DB: "00000000-0000-4000-8000-000000000003" },
    bindings: {
      ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: application, ACCESS_ADMIN_EMAILS: adminEmail,
      STAFF_PASSWORD_PEPPER: crypto.randomUUID(), GEO_PUSH_PUBLIC_KEY: "test-public-key", GEO_PUBLIC_ORIGIN: origin,
      GEO_CHAKEY_MODE: mode, GEO_PUBLIC_LIVE: "true", GEO_INBOX_ENABLED: "true", GEO_EVENTS_ENABLED: "true",
      ...overrides,
    },
    outboundService: () => Response.json({ keys: [publicJwk] }),
    serviceBindings: { ASSETS: () => new Response("old static deployment") },
    ...options,
  }));
}

test("ChaKey cutover keeps the customer site separate from both administrator logins", async () => {
  const old = "https://bcarmotors.com";
  const site = "https://chakeycatch.com";
  const path = "/cars/test001/?q=%EC%B0%A8&fuel=EV&fuel=LPG&utm_source=naver";
  for (const mode of ["", "verify", "live"]) {
    const app = productionRuntime(false, old, mode);
    try {
      const bucket = await app.getR2Bucket("GEO_PUBLIC_BUCKET");
      const prefix = "geo-public/inventory/";
      const html = '<html><head><meta charset="utf-8"></head><body data-geo-events>home</body></html>';
      const hash = createHash("sha256").update(html).digest("hex");
      await bucket.put(prefix + "objects/" + hash, html, { httpMetadata: { contentType: "text/html" } });
      await bucket.put(prefix + "current.json", JSON.stringify({
        version: 1, routes: {}, entrypoints: { "index.html": hash, "cars/index.html": hash },
      }));
      const get = (url: string) => app.dispatchFetch(url, { redirect: "manual" });
      const moved = mode === "live";
      assert.equal((await get("https://admin.chakeycatch.com/")).status, moved ? 302 : 404);
      const oldHome = await get(old + "/");
      assert.equal(oldHome.status, moved ? 301 : 200);
      assert.doesNotMatch(await oldHome.text(), /naver-site-verification/);
      const home = await get(site + "/");
      assert.equal(home.status, mode ? 200 : 404);
      if (mode) assert.equal(home.headers.get("X-Robots-Tag"), moved ? null : "noindex, nofollow");
      const homeHtml = await home.text();
      assert.equal(homeHtml.match(/naver-site-verification/g)?.length ?? 0, moved ? 1 : 0);
      if (moved) {
        const tag = '<meta name="naver-site-verification" content="6bf597a86fe1afc0408e105f85390fa53c458adc" />';
        assert.equal(homeHtml, html.replace("<head>", "<head>" + tag));
        const yeti = await app.dispatchFetch(site + "/", { headers: { "User-Agent": "Yeti/1.1" } });
        assert.ok((await yeti.text()).split("</head>")[0].includes(tag));
        assert.doesNotMatch(await (await get(site + "/cars/")).text(), /naver-site-verification/);
      }
      assert.equal((await get("https://bcarmotors.pages.dev/")).status, 404);
      assert.equal((await get(old + "/admin/")).status, 401);
      for (const route of ["/admin/", "/admin.css", "/api/admin/events", "/staff/", "/staff/api/listing", "/_geo-listings.json"]) {
        assert.equal((await get(site + route)).status, 404, route);
      }
      if (!moved) continue;
      assert.equal((await get(old + "/index.html?ref=old")).headers.get("Location"), site + "/?ref=old");
      for (const route of [path, "/cars", "/cars/themes/first-car/", "/reports/test001/", "/photos/car.webp", "/robots.txt", "/sitemap.xml"]) {
        const response = await get(old + route);
        assert.equal(response.status, 301);
        assert.equal(response.headers.get("Location"), site + route);
      }
      assert.equal((await app.dispatchFetch(old + path, { method: "HEAD", redirect: "manual" })).status, 301);
      assert.equal((await app.dispatchFetch(old + path, { method: "POST", redirect: "manual" })).status, 405);
      for (const name of ["consultations", "events"]) {
        const submit = (origin: string, target = origin) => app.dispatchFetch(target + "/api/" + name, {
          method: "POST", redirect: "manual", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}",
        });
        assert.equal((await submit(old)).status, 400);
        assert.equal((await submit(site)).status, 400);
        assert.equal((await submit(old, site)).status, 403);
      }
    } finally {
      await app.dispose();
    }
  }
});

test("ChaKey admin host shares accounts, checks both authentication methods and excludes customer endpoints", async t => {
  const admin = "https://admin.chakeycatch.com";
  const site = "https://chakeycatch.com";
  const old = "https://bcarmotors.com";
  const app = productionRuntime(false, old, "live");
  t.after(() => app.dispose());
  const db = (await app.getBindings()).GEO_DB as D1Database;
  await migrate(db);
  const bucket = await app.getR2Bucket("GEO_PUBLIC_BUCKET");
  const entrypoints: Record<string, string> = {};
  for (const [path, body] of Object.entries({
    "staff/login.html": '<a href="/">홈</a><a href="/admin/">로그인</a>',
    "staff/dashboard.html": '<a href="/cars/#inventory">매물</a>',
    "admin/accounts.html": '<div class="share"><a href="/staff/">https://bcarmotors.com/staff/</a></div>',
    "admin/index.html": "dashboard",
    "styles.css": "styles",
    "assets/staff.css": "form",
  })) {
    const hash = createHash("sha256").update(body).digest("hex");
    entrypoints[path] = hash;
    await bucket.put("geo-public/inventory/objects/" + hash, body, {
      httpMetadata: { contentType: path.endsWith(".html") ? "text/html; charset=utf-8" : "text/css" },
    });
  }
  await bucket.put("geo-public/inventory/current.json", JSON.stringify({ version: 1, routes: {}, entrypoints }));
  const get = (path: string, headers = {}) => app.dispatchFetch(admin + path, { headers, redirect: "manual" });
  const user = { username: "admin.test", password: crypto.randomUUID() };
  const post = (path: string, data: object, headers = {}, origin = admin) => app.dispatchFetch(admin + path, {
    method: "POST", headers: { ...headers, Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(data), redirect: "manual",
  });
  assert.equal((await get("/api/admin/inventory", { "Cf-Access-Jwt-Assertion": await jwt() })).status, 404);
  assert.equal((await app.dispatchFetch(site + "/api/partner/inventory")).status, 404);
  const home = await get("/?test=1");
  assert.equal(home.headers.get("Location"), "/staff/?test=1");
  assert.match(await (await get("/robots.txt")).text(), /Disallow: \//);
  assert.equal(await (await get("/staff/")).text(), '<a href="https://chakeycatch.com/">홈</a><a href="/admin/">로그인</a>');
  assert.equal(await (await get("/styles.css")).text(), "styles");
  assert.equal(await (await get("/assets/staff.css")).text(), "form");
  for (const path of ["/cars/", "/sitemap.xml", "/_geo-listings.json", "/api/events", "/api/consultations"]) {
    assert.equal((await get(path)).status, 404, path);
  }
  assert.equal((await post("/api/consultations", inquiry)).status, 404);
  assert.equal((await post("/api/events", validEvent)).status, 404);
  for (const path of ["/admin/", "/admin.js", "/api/admin/accounts", "/staff/api/consultations"]) {
    assert.equal((await get(path)).status, 401, path);
  }
  const owner = { "Cf-Access-Jwt-Assertion": await jwt() };
  const accounts = await get("/admin/accounts.html", owner);
  assert.equal(accounts.headers.get("Cache-Control"), "private, no-store");
  assert.match(await accounts.text(), />https:\/\/admin\.chakeycatch\.com\/staff\/</);
  assert.equal((await get("/admin/", { "Cf-Access-Jwt-Assertion": await jwt(adminEmail, "other") })).status, 401);
  assert.equal((await post("/api/admin/accounts", { ...user, action: "create" }, owner)).status, 201);
  for (const origin of [old, site]) {
    assert.equal((await post("/staff/login", user, {}, origin)).status, 403);
  }
  const login = await post("/staff/login", user);
  assert.equal(login.status, 200);
  const cookie = login.headers.get("Set-Cookie")!;
  assert.match(cookie, /^__Host-bcar-staff=/);
  assert.doesNotMatch(cookie, /Domain=/i);
  const staff = { Cookie: cookie.split(";")[0] };
  assert.equal(await (await get("/staff/", staff)).text(), '<a href="https://chakeycatch.com/cars/#inventory">매물</a>');
  assert.equal((await get("/staff/api/consultations", staff)).status, 200);
  assert.equal((await get("/api/admin/accounts", staff)).status, 401);
  assert.equal((await post("/api/admin/accounts", { ...user, action: "create" }, staff)).status, 401);
  assert.equal((await get("/api/admin/push", owner)).status, 200);
  assert.equal((await app.dispatchFetch(site + "/admin/", { headers: owner })).status, 404);
  assert.equal((await app.dispatchFetch(site + "/staff/", { headers: staff })).status, 404);
  assert.equal((await post("/staff/logout", {}, staff)).status, 200);
  assert.equal((await get("/staff/api/consultations", staff)).status, 401);
});

test("ChatGPT reads include cloud browsers, exclude crawlers and never start a direct visit", async t => {
  const app = productionRuntime(true);
  t.after(() => app.dispose());
  const db = (await app.getBindings<{ GEO_DB: D1Database }>()).GEO_DB;
  await migrate(db);
  const bucket = await app.getR2Bucket("GEO_PUBLIC_BUCKET");
  const prefix = "geo-public/inventory/";
  const html = '<body data-geo-events data-other="kept">BCAR</body>';
  const hash = createHash("sha256").update(html).digest("hex");
  await bucket.put(prefix + "objects/" + hash, html, { httpMetadata: { contentType: "text/html" } });
  await bucket.put(prefix + "current.json", JSON.stringify({ version: 1, routes: {}, entrypoints: { "index.html": hash } }));

  const cloud = {
    "User-Agent": "Mozilla/5.0 Chrome/130.0", "Signature-Agent": '"https://chatgpt.com"',
    "Signature-Input": 'sig1=("@authority");keyid="private-key-id"', Signature: "sig1=:YWJj:",
  };
  const read = async (headers: Record<string, string>, cf = {}) => {
    const response = await app.dispatchFetch(host + "/?utm_source=chatgpt.com", { headers, cf });
    assert.equal(response.status, 200);
    return response.text();
  };
  for (const headers of [
    { "User-Agent": "Mozilla/5.0 Chrome/130.0", Referer: "https://chatgpt.com/" },
    { ...cloud, "Signature-Agent": '"https://chatgpt.com.example.org"' },
    { ...cloud, "Signature-Agent": "https://chatgpt.com" },
    { ...cloud, Signature: "" }, { ...cloud, "Signature-Input": "" },
  ]) assert.equal(await read(headers), html);
  for (const detectionIds of [{}, null, "129220581", [], [123]]) {
    assert.equal(await read({}, { botManagement: { detectionIds } }), html);
  }
  const embedded = await read({ "User-Agent": "Mozilla/5.0 private-token", "X-Requested-With": "com.kakao.talk" });
  assert.match(embedded, /data-geo-app="kakaotalk"/);
  assert.match(embedded, /data-geo-events/);
  assert.doesNotMatch(embedded, /private-token|com.kakao.talk/);
  assert.equal(await read({ "X-Requested-With": "unknown.app" }), html);
  for (const headers of [cloud, { "User-Agent": "ChatGPT-User/1.0" },
    { "User-Agent": "GPTBot/1.0" }, { "User-Agent": "OAI-SearchBot/1.0" }]) {
    assert.equal(await read(headers), '<body data-other="kept">BCAR</body>');
  }
  assert.doesNotMatch(await read({}, { botManagement: { detectionIds: [129220581] } }), /data-geo-events/);
  const posted = await app.dispatchFetch(host + "/api/events", {
    method: "POST", headers: { ...cloud, Origin: host, "Content-Type": "application/json" },
    body: JSON.stringify({ id: crypto.randomUUID(), version: 2, name: "page_view", page: "home",
      visit: { id: crypto.randomUUID(), step: 1, entryPage: "home", channel: "direct", medium: "unknown" } }),
  });
  assert.equal(posted.status, 202);
  const headers = { "Cf-Access-Jwt-Assertion": await jwt() };
  const reports = host + "/api/admin/events";
  const summary = await (await app.dispatchFetch(reports, { headers })).json();
  assert.equal(summary.status.visits, 0);
  assert.deepEqual(summary.totals, [{ name: "agent_view", count: 5 }]);
  const log = await (await app.dispatchFetch(reports + "?view=log&name=chatgpt_view", { headers })).json();
  assert.deepEqual(log.events.map(e => e.detail).sort(), ["ChatGPT-Agent", "ChatGPT-Agent", "ChatGPT-User"]);
  assert.ok(log.events.every(e => e.name === "agent_view" && !e.visitId));
  assert.doesNotMatch(JSON.stringify(log), /private-key-id|YWJj|Chrome|utm_source/);
  await read({ "User-Agent": "YandexBot/3.0 private" });
  await read({}, { botManagement: { detectionIds: [0, 33564371] } });
  for (const agent of ["YandexBot", "Perplexity-User"]) {
    const filtered = await app.dispatchFetch(reports + "?view=log&name=agent:" + agent, { headers });
    assert.deepEqual((await filtered.json()).events.map(e => e.detail), [agent]);
  }
  assert.equal((await app.dispatchFetch(reports + "?view=log&name=agent:unknown", { headers })).status, 400);
  const event = { id: crypto.randomUUID(), version: 2, name: "page_view", page: "home",
    visit: { id: crypto.randomUUID(), step: 1, entryPage: "home", channel: "chatgpt", medium: "app" } };
  const send = (value: unknown) => app.dispatchFetch(host + "/api/events", {
    method: "POST", headers: { Origin: host, "Content-Type": "application/json" }, body: JSON.stringify(value),
  });
  assert.equal((await send({ ...event, visit: { ...event.visit, channel: "direct" } })).status, 400);
  assert.equal((await send(event)).status, 202);
  const apps = await (await app.dispatchFetch(reports + "?view=acquisition&kind=app", { headers })).json();
  assert.equal(apps.totals.visits, 1);
  assert.equal(apps.totals.aiVisits, 0);
  assert.equal(apps.rows[0].channel, "chatgpt");
  const traffic = await (await app.dispatchFetch(reports, { headers })).json();
  assert.equal(traffic.topSources[0].kind, "app");
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM events WHERE source='agent'").first()).n, 4);
  assert.deepEqual(traffic.agents, apps.agents);
  assert.equal(traffic.status.count, 8);
  const { GEO_CRAWLERS } = await app.getBindings();
  const stub = GEO_CRAWLERS.getByName("public-v1");
  const first = await stub.log(traffic.since, traffic.until, "GPTBot", null, [], 1);
  await db.prepare(`INSERT INTO events(source,event_id,schema_version,name,page,detail,received_at)
    VALUES('agent',?,2,'agent_view','home','GPTBot',?)`).bind(crypto.randomUUID(), first[0].receivedAt).run();
  for (let i = 0; i < 32; i++) await stub.record("GPTBot", "detail", listing);
  const merged = await (await app.dispatchFetch(reports, { headers })).json();
  assert.deepEqual(merged.agents[0], { agent: "GPTBot", count: 34, listings: 32 });
  assert.equal(merged.status.count, 41);
  const filter = reports + "?view=log&name=agent:GPTBot";
  const get = async url => (await app.dispatchFetch(url, { headers })).json();
  const batch = await get(filter);
  const more = await get(filter + "&before=" + batch.next);
  assert.equal(batch.events.length, 30);
  assert.equal(more.events.length, 4);
  assert.equal(more.next, null);
  assert.equal(new Set([...batch.events, ...more.events].map(row => row.id)).size, 34);
  assert.equal((await get(filter + "&listing=" + otherListing)).events.length, 0);
  assert.equal((await get(filter + "&channel=direct")).events.length, 0);
  await stub.archive();
  await stub.archive();
  const archive = await app.getR2Bucket("ARCHIVE");
  const lines = [];
  for (const {key} of (await archive.list({ prefix: "v1/" })).objects) {
    const file = await archive.get(key);
    lines.push(...gunzipSync(await file.arrayBuffer()).toString().trim().split("\n").map(line => JSON.parse(line)));
  }
  assert.equal(lines.length, 35);
  assert.doesNotMatch(JSON.stringify(lines), /utm_source|private|ChatGPT/);
});

test("production routes use only the approved release and restrict admin access", async () => {
  const production = productionRuntime();
  const prefix = "geo-public/inventory";
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const approved = digest("approved photo");
  const hidden = digest("private photo");
  const path = `/photos/${approved}.jpg`;
  const report = "reports/v" + "a".repeat(21) + "/index.html";
  const viewer = digest("verified ZIP viewer");
  const disclosure = "cars/disclosures/" + digest("seller") + ".html";
  try {
    const bucket = await production.getR2Bucket("GEO_PUBLIC_BUCKET");
    const database = (await production.getBindings<{ GEO_DB: D1Database }>()).GEO_DB;
    await migrate(database);
    const upload = async (value: string) => {
      const hash = digest(value);
      await bucket.put(`${prefix}/objects/${hash}`, value);
      return hash;
    };
    for (const [hash, photo] of [[approved, "approved photo"], [hidden, "private photo"]]) {
      await bucket.put(`assets/sha256/${hash.slice(0, 2)}/${hash}`, photo);
    }
    await bucket.put(`geo-preview/inventory/objects/${viewer}`, "verified ZIP viewer", {
      httpMetadata: { contentType: "text/html; charset=utf-8" },
    });
    const switchRelease = async (showPhoto: boolean) => {
      const entries = Object.entries({
        "index.html": await upload("BCAR Motors"),
        "robots.txt": await upload("User-agent: *"),
        "sitemap.xml": await upload("<urlset/>"),
        "cars/index.html": await upload("inventory"),
        "cars/catalog.json": await upload("[]"),
        "cars/test001/index.html": await upload(detailPage()),
        ["cars/v" + "a".repeat(21) + "/index.html"]: await upload("vehicle"),
        "admin/index.html": await upload("consultation inbox"),
        "_geo-listings.json": await upload(JSON.stringify([listing])),
        ...(showPhoto ? { [path.slice(1)]: approved, [report]: viewer, [disclosure]: await upload("seller") } : {}),
      });
      const grouped = Map.groupBy(entries, ([name]) => digest(name).slice(0, 2));
      const routes = Object.fromEntries(await Promise.all([...grouped].map(async ([key, group]) =>
        [key, await upload(JSON.stringify(Object.fromEntries(group)))])));
      const entrypoints = { "app.js": await upload("test script"), "assets/pretendard.woff2": await upload("test font") };
      await bucket.put(`${prefix}/current.json`, JSON.stringify({ version: 1, routes, entrypoints }));
    };
    await switchRelease(true);
    for (const path of ["/cars", "/cars/test001"]) {
      const tags = "?utm_source=naver_blog&utm_medium=referral&q=%EC%B0%A8&ttclid=example";
      const redirect = await production.dispatchFetch(host + path + tags, { redirect: "manual" });
      assert.equal(redirect.status, 308);
      assert.equal(new URL(redirect.headers.get("Location")!, host).href, host + path + "/" + tags);
    }
    const proof = await production.dispatchFetch(host + "/" + indexNowKey + ".txt");
    assert.equal(proof.headers.get("X-Robots-Tag"), "noindex");
    assert.equal(await proof.text(), indexNowKey);
    assert.equal((await production.dispatchFetch(host + "/wrong-key.txt")).status, 404);
    assert.equal((await production.dispatchFetch(host + "/" + indexNowKey + ".txt", {method:"POST"})).status, 405);
    const index = await production.dispatchFetch(host + "/");
    assert.equal(await index.text(), "BCAR Motors");
    assert.equal(index.headers.get("Cache-Control"), "private, no-store");
    const versionedScript = await production.dispatchFetch(host + "/app.js?v=123");
    assert.equal(await versionedScript.text(), "test script");
    assert.equal(versionedScript.headers.get("Cache-Control"), "private, max-age=86400");
    assert.equal((await production.dispatchFetch(host + "/app.js")).headers.get("Cache-Control"), "private, no-store");
    const font = await production.dispatchFetch(host + "/assets/pretendard.woff2");
    assert.equal(font.headers.get("Cache-Control"), "private, max-age=2592000");
    assert.equal(index.headers.get("X-Robots-Tag"), null);
    for (const route of ["/cars/", "/cars/test001/", "/robots.txt", "/sitemap.xml"]) {
      const response = await production.dispatchFetch(host + route);
      assert.equal(response.status, 200, route);
      assert.equal(response.headers.get("X-Robots-Tag"), null, route);
    }
    assert.equal((await production.dispatchFetch(host + "/cars/catalog.json")).headers.get("X-Robots-Tag"), "noindex, nofollow");
    assert.equal((await production.dispatchFetch("https://legacy.example.test/")).status, 404);
    assert.equal(await (await production.dispatchFetch(host + path)).text(), "approved photo");
    const photoHead = await production.dispatchFetch(host + path, { method: "HEAD" });
    assert.equal(photoHead.status, 200);
    assert.equal(photoHead.headers.get("Content-Type"), "image/jpeg");
    assert.equal(await photoHead.text(), "");
    const view = await production.dispatchFetch(host + "/" + report);
    assert.equal(await view.text(), "verified ZIP viewer");
    assert.equal(view.headers.get("X-Robots-Tag"), "noindex, nofollow");
    assert.match(view.headers.get("Content-Type")!, /text\/html/);
    assert.equal(view.headers.get("Cache-Control"), "private, no-store");
    const disclosureResponse = await production.dispatchFetch(host + "/" + disclosure);
    assert.equal(await disclosureResponse.text(), "seller");
    assert.equal(disclosureResponse.headers.get("X-Robots-Tag"), "noindex, nofollow");
    assert.equal(disclosureResponse.headers.get("Cache-Control"), "private, no-store");
    for (const file of ["original.html", "view.html", "inspection.zip"]) {
      assert.equal((await production.dispatchFetch(host + "/" + report.replace("index.html", file))).status, 404);
    }
    assert.equal((await production.dispatchFetch(host + `/photos/${hidden}.jpg`)).status, 404);
    assert.equal((await production.dispatchFetch(host + "/_geo-listings.json")).status, 404);
    assert.equal((await production.dispatchFetch(host + "/admin/")).status, 401);
    assert.equal((await production.dispatchFetch(host + "/api/admin/consultations")).status, 401);
    const adminHeaders = { "Cf-Access-Jwt-Assertion": await jwt() };
    assert.equal(await (await production.dispatchFetch(host + "/admin/", { headers: adminHeaders })).text(), "consultation inbox");
    const pushPath = host + "/api/admin/push";
    assert.equal((await production.dispatchFetch(pushPath)).status, 401);
    assert.deepEqual(await (await production.dispatchFetch(pushPath, { headers: adminHeaders })).json(), { publicKey: "test-public-key" });
    const endpoint = "https://web.push.apple.com/test-path";
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const keys = {
      p256dh: Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url"),
      auth: Buffer.alloc(16, 3).toString("base64url"),
    };
    const push = (action: string, fields = {}, origin = host) => production.dispatchFetch(pushPath, {
      method: "POST", headers: { ...adminHeaders, Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ action, endpoint, ...fields }),
    });
    assert.equal((await push("subscribe", keys, "https://other.example.test")).status, 403);
    assert.equal((await push("subscribe", { ...keys, endpoint: "https://other.example.test/message" })).status, 400);
    assert.equal((await push("subscribe", { ...keys, p256dh: "bad" })).status, 400);
    assert.deepEqual(await (await push("subscribe", keys)).json(), { enabled: true });
    assert.deepEqual(await (await push("status")).json(), { enabled: true });
    assert.deepEqual(await (await push("remove")).json(), { enabled: false });
    assert.deepEqual(await (await push("status")).json(), { enabled: false });
    const agents = ["ChatGPT-User", "GPTBot", "PerplexityBot", "Gemini", "Googlebot", "PickleBot", "OAI-SearchBot", "CustomBot"];
    for (const agent of agents) {
      const headers = { "User-Agent": "Mozilla/5.0 (compatible; " + agent + "/1.0; private-value)" };
      const read = await production.dispatchFetch(host + "/cars/test001/?q=secret", { headers });
      assert.equal(read.status, 200);
      await read.text();
      await (await production.dispatchFetch(host + path, { headers })).arrayBuffer();
      await (await production.dispatchFetch(host + "/cars/unknown/", { headers })).arrayBuffer();
      await (await production.dispatchFetch(host + "/", { method: "HEAD", headers })).arrayBuffer();
    }
    const script = await production.dispatchFetch(host + "/api/events", {
      method: "POST", headers: { Origin: host, "Content-Type": "application/json", "User-Agent": "GPTBot/1.0" },
      body: JSON.stringify({ ...validEvent, id: crypto.randomUUID() }),
    });
    assert.equal(script.status, 202);
    const summary = await (await production.dispatchFetch(host + "/api/admin/events", { headers: adminHeaders })).json();
    assert.equal(summary.status.visits, 0);
    assert.deepEqual(summary.totals, [{ name: "agent_view", count: agents.length }]);
    assert.deepEqual(summary.listings, []);
    assert.deepEqual(summary.agents.map(row => row.agent).sort(), [...agents.slice(0, -1), "other-bot"].sort());
    const agentLog = await (await production.dispatchFetch(host + "/api/admin/events?view=log&name=agent_view", { headers: adminHeaders })).json();
    assert.equal(agentLog.events.length, agents.length);
    assert.ok(agentLog.events.every(row => !row.visitId && row.listingId === listing));
    assert.doesNotMatch(JSON.stringify(agentLog), /private-value|secret|CustomBot/);
    const source = "thebestcar";
    const approvalPath = host + "/api/admin/approvals";
    assert.equal((await production.dispatchFetch(approvalPath)).status, 401);
    const progressPath = approvalPath + "?status";
    assert.equal((await production.dispatchFetch(progressPath)).status, 401);
    const progress = async () => {
      const reply = await production.dispatchFetch(progressPath, { headers: adminHeaders });
      assert.equal(reply.status, 200);
      assert.match(reply.headers.get("cache-control")!, /no-store/);
      return reply.json() as Promise<{ stage: string; published: number; done: number }>;
    };
    assert.equal((await progress()).stage, "idle");
    const review = async (value: unknown) => {
      const contents = JSON.stringify(value);
      const hash = digest(contents);
      await bucket.put(`geo-public/review/objects/${hash}`, contents);
      return hash;
    };
    const candidateId = "v" + "a".repeat(21);
    const candidatePage = await review([{ id: candidateId, name: "예시 모닝", priceManwon: 700, photos: [approved] }]);
    const revision = await review({source, count: 1, pages: [candidatePage]});
    await bucket.put("geo-preview/inventory/current.json", JSON.stringify({version: 1, approvalReview: {[source]: {revision, count: 1}}}));
    const approval = async (fields: Record<string, unknown>) => production.dispatchFetch(approvalPath, {
      method: "POST", headers: { ...adminHeaders, Origin: host, "Content-Type": "application/json" },
      body: JSON.stringify({source, revision, action: "approve", scope: "source", confirmed: true, ...fields}),
    });
    assert.equal(await bucket.get("geo-public/approvals.json"), null);
    const candidates = await production.dispatchFetch(approvalPath, { headers: adminHeaders });
    const [candidate] = (await candidates.json() as { candidates: { approved: boolean; saleManwon: number }[] }).candidates;
    assert.equal(candidate.approved, false);
    assert.equal(candidate.saleManwon, 700);
    assert.equal((await approval({confirmed: false})).status, 400);
    assert.equal((await approval({revision: hidden})).status, 409);
    assert.equal((await approval({scope: "listings", page: 0, ids: ["v" + "b".repeat(21)]})).status, 409);
    assert.equal((await approval({})).status, 200);
    const saved = await bucket.get("geo-public/approvals.json");
    assert.equal((await saved!.json() as {groups: Record<string, string>}).groups[source], revision);
    assert.equal((await progress()).stage, "queued");
    const progressKey = `geo-public/progress/${saved!.etag}.json`;
    await bucket.put(progressKey, JSON.stringify({stage: "publishing", done: 5, total: 10}));
    assert.equal((await progress()).done, 5);
    await bucket.put(progressKey, JSON.stringify({stage: "failed"}));
    assert.equal((await progress()).stage, "failed");
    const pointer = await (await bucket.get(prefix + "/current.json"))!.json<Record<string, unknown>>();
    await bucket.put(prefix + "/current.json", JSON.stringify({
      ...pointer, approvalRevision: saved!.etag, listingCount: 1,
    }));
    assert.equal((await progress()).stage, "complete");
    assert.equal((await progress()).published, 1);
    assert.equal((await approval({action: "revoke", scope: "listings", page: 0, ids: [candidateId]})).status, 200);
    assert.equal((await progress()).stage, "queued");
    assert.equal((await progress()).published, 1);
    const revoked = await production.dispatchFetch(approvalPath, { headers: adminHeaders });
    const current = await revoked.json() as {
      editVersion: string; business: Record<string, string>; customBusiness: boolean; candidates: {approved: boolean}[];
    };
    assert.equal(current.candidates[0].approved, false);
    assert.equal(current.customBusiness, false);
    assert.equal(current.business.name, "더베스트자동차");
    assert.equal(current.business.association, "경기도자동차매매사업조합");
    assert.equal(current.business.agent, "김경찬");
    assert.equal(current.business.card, "GC23-00901");
    const business = {...current.business, agent: "담당자", card: "A100", fax: "", email: "contact@example.org"};
    const edit = {action: "disclose", scope: "business", fields: business, editVersion: current.editVersion};
    assert.equal((await approval({...edit, confirmed: false})).status, 400);
    assert.equal((await approval({...edit, fields: {...business, email: "bad"}})).status, 400);
    assert.equal((await approval({...edit, fields: {...business, card: ""}})).status, 400);
    assert.equal((await approval({...edit, fields: {...business, trade: "직접매도"}})).status, 400);
    assert.equal((await approval(edit)).status, 200);
    assert.equal((await approval(edit)).status, 409);
    const reviewData = async () => (await (await production.dispatchFetch(approvalPath, {headers: adminHeaders})).json()) as {
      editVersion: string; business: unknown; candidates: {approved: boolean; seller: unknown}[];
    };
    const updated = await reviewData();
    assert.deepEqual(updated.business, business);
    const fields = {options: "열선,후방 카메라"};
    const sale = {...edit, scope: "seller", page: 0, ids: [candidateId], fields, editVersion: updated.editVersion};
    for (const key of ["agent", "card", "association", "dealer", "trade", "ownerDealer"]) {
      assert.equal((await approval({...sale, fields: {...fields, [key]: "타인"}})).status, 400);
    }
    assert.equal((await approval({...sale, fields: {...fields, options: "<script>"}})).status, 400);
    assert.equal((await approval({...sale, fields: {trade: "매매알선", ownerDealer: "다른 업체"}})).status, 400);
    assert.equal((await approval(sale)).status, 200);
    const changed = await reviewData();
    assert.deepEqual(changed.candidates[0].seller, fields);
    assert.equal(changed.candidates[0].approved, false);
    assert.equal((await approval({...sale, fields: null, editVersion: changed.editVersion})).status, 200);
    const cleared = await reviewData();
    assert.equal(cleared.candidates[0].seller, null);
    assert.deepEqual(cleared.business, business);
    assert.equal((await approval({...edit, fields: null, editVersion: cleared.editVersion})).status, 200);
    assert.deepEqual((await reviewData()).business, current.business);
    const auto = {version: 1, publicationMode: "eligible", listings: {}};
    await bucket.put("geo-public/approvals.json", JSON.stringify(auto));
    const automatic = await reviewData();
    assert.equal(automatic.candidates[0].approved, true);
    assert.equal((await approval({scope: "source"})).status, 409);
    const remove = {action: "revoke", scope: "listingId", ids: [candidateId], editVersion: automatic.editVersion, confirmed: false};
    assert.equal((await approval({...remove, ids: ["v" + "9".repeat(21)]})).status, 404);
    assert.equal((await approval(remove)).status, 200);
    assert.equal((await approval(remove)).status, 409);
    assert.equal((await reviewData()).candidates[0].approved, false);
    assert.equal((await approval({scope: "listings", page: 0, ids: [candidateId]})).status, 200);
    assert.equal((await reviewData()).candidates[0].approved, true);
    assert.equal((await approval({action: "revoke", scope: "listings", page: 0, ids: [candidateId]})).status, 200);
    assert.equal((await reviewData()).candidates[0].approved, false);
    const sent = await production.dispatchFetch(host + "/api/consultations", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Origin": host, "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify(inquiry),
    });
    assert.equal(sent.status, 201);
    const inbox = await production.dispatchFetch(host + "/api/admin/consultations", { headers: adminHeaders });
    assert.equal((await inbox.json() as { consultations: unknown[] }).consultations.length, 1);
    await switchRelease(false);
    assert.equal((await production.dispatchFetch(host + "/" + disclosure)).status, 404);
    assert.equal((await production.dispatchFetch(host + path)).status, 404);
    assert.equal((await production.dispatchFetch(host + path + "?retry=1")).status, 404);
    assert.equal((await production.dispatchFetch(host + "/" + report)).status, 404);
    await switchRelease(true);
    assert.equal(await (await production.dispatchFetch(host + path)).text(), "approved photo");
  } finally {
    await production.dispose();
  }
});

test("authenticated Pages routes reject absent, forged, expired, wrong-audience and non-admin tokens", async () => {
  for (const path of ["/admin", "/admin/", "/admin/index.html", "/api/admin/consultations", "/api/admin/events"]) {
    const anonymous = await runtime.dispatchFetch(host + path);
    assert.equal(anonymous.status, 401, path);
    const denied = await runtime.dispatchFetch(host + path, {
      headers: { "Cf-Access-Jwt-Assertion": await jwt("viewer@example.test") },
    });
    assert.equal(denied.status, 403, path);
  }
  for (const token of [
    await jwt(adminEmail, "other-application"),
    await jwt(adminEmail, application, "-1m"),
    await jwt(adminEmail, application, "5m", wrongKey),
  ]) {
    const denied = await runtime.dispatchFetch(host + "/api/admin/consultations", {
      headers: { "Cf-Access-Jwt-Assertion": token },
    });
    assert.equal(denied.status, 401);
  }
  const accepted = await runtime.dispatchFetch(host + "/admin/", {
    headers: { "Cf-Access-Jwt-Assertion": await jwt() },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.headers.get("Cache-Control"), "private, no-store");
  assert.equal(await accepted.text(), "admin test page");
});

test("private R2 refresh removes old detail pages and keeps demo access read only", async () => {
  const review = new Miniflare(convertV4MiniflareOptions({
    modules: true, modulesRoot: temporary, scriptPath: join(temporary, "index.js"),
    cf: false, compatibilityDate: "2026-12-06",
    r2Buckets: { GEO_PREVIEW_BUCKET: "test-geo" },
    d1Databases: { GEO_DB: "00000000-0000-4000-8000-000000000002" },
    bindings: {
      ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: application,
      ACCESS_ADMIN_EMAILS: adminEmail, GEO_REVIEW_EMAILS: "demo@example.test",
      GEO_INBOX_ENABLED: "true", GEO_PUBLIC_ORIGIN: host,
    },
    outboundService: () => Response.json({ keys: [publicJwk] }),
    serviceBindings: { ASSETS: () => new Response("legacy static page") },
  }));
  const prefix = "geo-preview/inventory";
  const path = "cars/test001/index.html";
  const photoReviewPath = "_geo-photo-exclusions.json";
  const photoReview = {
    pending: 0,
    listings: [{ listingId: listing, name: "예시 모닝", excluded: 1, total: 1, reasons: { "ad-banner": 1 } }],
  };
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  try {
    const bucket = await review.getR2Bucket("GEO_PREVIEW_BUCKET");
    const testDatabase = (await review.getBindings<{ GEO_DB: D1Database }>()).GEO_DB;
    await migrate(testDatabase);
    const upload = async (value: string) => {
      const hash = digest(value);
      await bucket.put(`${prefix}/objects/${hash}`, value);
      return hash;
    };
    const switchTo = async (pages: Record<string, string>) => {
      const partitions = new Map<string, Record<string, string>>();
      for (const [name, contents] of Object.entries(pages)) {
        const key = digest(name).slice(0, 2);
        const group = partitions.get(key) ?? {};
        group[name] = await upload(contents);
        partitions.set(key, group);
      }
      const routes = Object.fromEntries(await Promise.all([...partitions].map(async ([key, group]) =>
        [key, await upload(JSON.stringify(group))])));
      await bucket.put(`${prefix}/current.json`, JSON.stringify({ version: 1, routes }));
    };
    await switchTo({
      "index.html": "active inventory", [path]: "active vehicle", "_geo-listings.json": JSON.stringify([listing]),
      [photoReviewPath]: JSON.stringify(photoReview),
    });
    const demoToken = await jwt("demo@example.test");
    const adminToken = await jwt();
    const headers = { "Cf-Access-Jwt-Assertion": demoToken };
    const url = host + "/cars/test001/";
    const submit = (key: string) => review.dispatchFetch(host + "/api/consultations", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: host, "Idempotency-Key": key, "Cf-Access-Jwt-Assertion": adminToken },
      body: JSON.stringify({ listingId: listing, contact: "reply@example.test", message: "검토 문의" }),
    });
    assert.equal((await review.dispatchFetch(url)).status, 401);
    assert.equal(await (await review.dispatchFetch(url, { headers })).text(), "active vehicle");
    assert.equal((await review.dispatchFetch(host + "/admin/", { headers })).status, 403);
    assert.equal((await review.dispatchFetch(host + "/api/consultations", { headers, method: "POST" })).status, 403);
    const reviewUrl = host + "/" + photoReviewPath;
    assert.equal((await review.dispatchFetch(reviewUrl)).status, 401);
    for (const method of ["GET", "HEAD"]) {
      assert.equal((await review.dispatchFetch(reviewUrl, { headers, method })).status, 403);
    }
    const adminHeaders = { "Cf-Access-Jwt-Assertion": adminToken };
    const visible = await review.dispatchFetch(reviewUrl, { headers: adminHeaders });
    assert.equal(visible.status, 200);
    assert.equal(visible.headers.get("Cache-Control"), "private, no-store");
    assert.deepEqual(await visible.json(), photoReview);
    const originalRequest = crypto.randomUUID();
    assert.equal((await submit(originalRequest)).status, 201);
    const noExclusions = { pending: 0, listings: [] };
    await switchTo({ "index.html": "updated inventory", "_geo-listings.json": "[]", [photoReviewPath]: JSON.stringify(noExclusions) });
    assert.equal((await review.dispatchFetch(url, { headers })).status, 404);
    assert.equal(await (await review.dispatchFetch(host, { headers })).text(), "updated inventory");
    assert.deepEqual(await (await review.dispatchFetch(reviewUrl, { headers: adminHeaders })).json(), noExclusions);
    assert.equal((await submit(originalRequest)).status, 200);
    assert.equal((await submit(crypto.randomUUID())).status, 400);
  } finally {
    await review.dispose();
  }
});

test("consultation, duplicate receipt, catalog removal, status updates and redacted report", async () => {
  const api = "/api/consultations";
  assert.equal((await runtime.dispatchFetch("https://different.example.test" + api, { method: "POST" })).status, 404);
  assert.equal((await post(api, inquiry, crypto.randomUUID(), "https://other.example.test")).status, 403);
  assert.equal((await post(api, { ...inquiry, contact: "bad" }, crypto.randomUUID())).status, 400);
  assert.equal((await post(api, { ...inquiry, listingId: unlisted }, crypto.randomUUID())).status, 400);
  assert.equal((await post(api, { ...inquiry, message: "a".repeat(20_000) }, crypto.randomUUID())).status, 413);

  const key = crypto.randomUUID();
  const attempts = await Promise.all([post(api, inquiry, key), post(api, inquiry, key)]);
  assert.deepEqual(attempts.map(response => response.status).sort(), [200, 201]);
  const [{ receipt }, duplicate] = await Promise.all(attempts.map(response => response.json()));
  assert.match(receipt, /^BCAR-[0-9A-F]{16}$/);
  assert.deepEqual(duplicate, { receipt });
  assert.equal((await post(api, { ...inquiry, message: "changed" }, key)).status, 409);

  publicListings = [otherListing];
  const archived = await post(api, inquiry, key);
  assert.equal(archived.status, 200);
  assert.deepEqual(await archived.json(), { receipt });
  assert.equal((await post(api, inquiry, crypto.randomUUID())).status, 400);

  const events = "/api/events";
  const event = { ...validEvent, id: crypto.randomUUID() };
  assert.equal((await post(events, event)).status, 202);
  assert.equal((await post(events, event)).status, 202);
  assert.equal((await post(events, { ...event, name: "consultation_received" })).status, 400);
  assert.equal((await post(events, { ...event, contact: inquiry.contact })).status, 400);
  assert.equal((await post(events, { ...event, page: "home" })).status, 400);
  assert.equal((await post(events, { ...event, id: crypto.randomUUID(), page: "inventory", name: "search_submit", listingId: undefined })).status, 202);

  const token = await jwt();
  const inbox = "/api/admin/consultations";
  const headers = { "Cf-Access-Jwt-Assertion": token };
  const newRequests = await runtime.dispatchFetch(host + inbox + "?status=new", { headers });
  assert.equal(newRequests.status, 200);
  const [found] = (await newRequests.json()).consultations;
  assert.equal(found.receipt, receipt);
  assert.equal(found.listingId, inquiry.listingId);
  assert.equal(found.contact, inquiry.contact);
  assert.equal(found.message, inquiry.message);
  assert.equal(found.status, "new");
  assert.equal(found.version, 1);

  const setStatus = (status: string, version: number, origin = host) =>
    runtime.dispatchFetch(host + inbox + "/" + receipt, {
      method: "PATCH",
      headers: { ...headers, Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ status, version }),
    });
  assert.equal((await setStatus("in_progress", 1, "https://other.example.test")).status, 403);
  assert.equal((await setStatus("in_progress", 1)).status, 200);
  assert.equal((await setStatus("complete", 1)).status, 409);
  assert.equal((await setStatus("complete", 2)).status, 200);
  assert.equal((await setStatus("complete", 2)).status, 200);
  const history = await db.prepare("SELECT status, changed_by FROM consultation_status_history ORDER BY version").all();
  assert.deepEqual(history.results, [
    { status: "in_progress", changed_by: adminEmail },
    { status: "complete", changed_by: adminEmail },
  ]);

  const report = await runtime.dispatchFetch(host + "/api/admin/events?days=1&listing=" + listing, { headers });
  assert.equal(report.status, 200);
  const result = await report.json();
  assert.equal(new Date(result.since).getUTCHours(), 15);
  assert.equal(result.until - result.since, 86_400_000);
  assert.deepEqual(result.totals, [
    { name: "consultation_received", count: 1 },
    { name: "listing_view", count: 1 },
    { name: "search_submit", count: 1 },
  ]);
  assert.deepEqual(result.listings, [
    { listingId: listing, name: "consultation_received", count: 1 },
    { listingId: listing, name: "listing_view", count: 1 },
  ]);
  const rows = await db.prepare("SELECT * FROM events").all();
  assert.equal(rows.results.length, 3);
  const rendered = JSON.stringify({ result, events: rows.results });
  for (const secret of [inquiry.contact, inquiry.message, receipt, key]) assert.ok(!rendered.includes(secret));
});

test("a visit keeps its first source through receipt and filters, without exposing inquiry data", async () => {
  const visit = {
    id: crypto.randomUUID(), step: 1, channel: "naver", medium: "cpc", campaign: "bcar-spring",
    entryPage: "detail", entryListing: otherListing,
  };
  const viewed = { ...validEvent, listingId: otherListing, version: 2, id: crypto.randomUUID(), visit };
  for (const invalid of [
    { visit: { ...visit, step: 0 } }, { visit: undefined }, { visit: { ...visit, referrer: "https://example.test/private" } },
    { visit: { ...visit, channel: inquiry.contact } }, { visit: { ...visit, campaign: "bcar-test01012345678" } },
    { visit: { ...visit, entryListing: undefined } }, { visit: { ...visit, entryPage: "home" } },
    { name: "consultation_received" }, { detail: inquiry.message }, { name: "favorite_add", listingId: undefined },
    { name: "filter_change", page: "inventory", listingId: undefined, detail: "free-text" },
  ]) {
    assert.equal((await post("/api/events", { ...viewed, ...invalid })).status, 400);
  }
  for (const event of [
    viewed, viewed,
    { ...viewed, id: crypto.randomUUID(), name: "favorite_add", visit: { ...visit, step: 2, channel: "google" } },
    { ...viewed, id: crypto.randomUUID(), name: "search_submit", page: "saved", listingId: undefined, detail: "few", visit: { ...visit, step: 3 } },
  ]) assert.equal((await post("/api/events", event)).status, 202);

  const key = crypto.randomUUID();
  const submit = (context: unknown) => runtime.dispatchFetch(host + "/api/consultations", {
    method: "POST", body: JSON.stringify({ ...inquiry, listingId: otherListing }),
    headers: { Origin: host, "Content-Type": "application/json", "Idempotency-Key": key, "X-Geo-Visit": JSON.stringify(context) },
  });
  const attempt = { ...visit, step: 4 };
  const received = await submit(attempt);
  assert.equal(received.status, 201);
  const { receipt } = await received.json();
  assert.equal((await submit(attempt)).status, 200);
  // Simulate the browser event arriving after the server has already accepted the request.
  assert.equal((await post("/api/events", { ...viewed, id: crypto.randomUUID(), name: "consultation_submit", visit: attempt })).status, 202);
  const saved = await db.prepare("SELECT pending_visit, pending_step FROM consultations WHERE receipt = ?").bind(receipt).first();
  assert.deepEqual(saved, { pending_visit: null, pending_step: null });

  const headers = { "Cf-Access-Jwt-Assertion": await jwt() };
  const read = (query: string) => runtime.dispatchFetch(host + "/api/admin/events?" + query, { headers });
  const report = await (await read("days=7")).json();
  assert.equal(report.status.visits, 1);
  assert.deepEqual(report.acquisition, [
    { channel: "naver", medium: "cpc", campaign: "bcar-spring", visits: 1, views: 1, opens: 0, receipts: 1 },
  ]);
  const path = "view=log&visit=" + visit.id;
  const log = await read(path);
  assert.equal(log.headers.get("Cache-Control"), "private, no-store");
  const data = await log.json();
  assert.equal(data.next, null);
  assert.deepEqual(data.events.map(event => event.name), [
    "listing_view", "favorite_add", "search_submit", "consultation_submit", "consultation_received",
  ]);
  assert.equal(data.events[0].entryListing, otherListing);
  assert.equal(data.events[2].detail, "few");
  assert.equal((await (await read(path + "&listing=" + otherListing)).json()).events.length, 4);
  assert.equal((await (await read(path + "&channel=google")).json()).events.length, 0);
  assert.equal((await (await read(path + "&channel=naver&name=favorite_add")).json()).events.length, 1);
  for (const filter of ["channel=bogus", "name=toString", "before=0", "visit=abc", "listing=!", "days=0"]) {
    assert.equal((await read("view=log&" + filter)).status, 400);
  }
  const rendered = JSON.stringify({ report, data });
  for (const secret of [key, receipt, inquiry.contact, inquiry.message, viewed.id]) assert.ok(!rendered.includes(secret));
});

test("activity pagination is stable even for events received in the same millisecond", async () => {
  const at = Date.now();
  await db.batch(Array.from({length: 31}, () =>
    db.prepare(`INSERT INTO events (source, event_id, schema_version, name, page, listing_id, received_at)
      VALUES ('browser', ?, 1, 'listing_view', 'detail', 'legacy1', ?)`).bind(crypto.randomUUID(), at)));
  const headers = { "Cf-Access-Jwt-Assertion": await jwt() };
  const path = host + "/api/admin/events?view=log&listing=legacy1";
  const first = await (await runtime.dispatchFetch(path, { headers })).json();
  assert.equal(first.events.length, 30);
  assert.equal(first.events[0].visitId, null);
  assert.equal(first.events[0].channel, null);
  const second = await (await runtime.dispatchFetch(path + "&before=" + first.next, { headers })).json();
  assert.equal(second.events.length, 1);
  assert.equal(second.next, null);
  assert.equal(new Set([...first.events, ...second.events].map(item => item.id)).size, 31);
});

test("migration preserves historical receipts and events without inferring visits", async () => {
  const legacy = (await runtime.getBindings<{ LEGACY_DB: D1Database }>()).LEGACY_DB;
  await migrate(legacy, ["0001_inbox.sql"]);
  await legacy.prepare(`INSERT INTO consultations (idempotency_key, receipt, listing_id, contact, message, created_at, updated_at)
    VALUES ('key', 'old-receipt', 'test001', 'contact', 'message', 100, 100)`).run();
  await legacy.prepare(`INSERT INTO events VALUES ('browser', 'old-event', 1, 'page_view', 'home', NULL, 50)`).run();
  const history = async () => (await legacy.prepare(`SELECT source, event_id, schema_version, name, page, listing_id,
    received_at FROM events ORDER BY received_at`).all()).results;
  const before = await history();
  assert.equal(before.length, 2);
  await migrate(legacy, ["0002_visits.sql", "0003_visitors.sql"]);
  await legacy.prepare(`INSERT INTO visits (id, channel, medium, entry_page, created_at)
    VALUES ('legacy', 'google', 'search', 'home', 75)`).run();
  await migrate(legacy, ["0004_acquisition.sql"]);
  assert.deepEqual(await legacy.prepare("SELECT channel, source_tag, medium_tag, referrer_host, signal FROM visits").first(),
    { channel: "google", source_tag: null, medium_tag: null, referrer_host: null, signal: null });
  assert.deepEqual(await history(), before);
  assert.equal(await legacy.prepare("SELECT COUNT(visit_id) AS n FROM events").first("n"), 0);
  assert.equal(await legacy.prepare("SELECT receipt FROM consultations").first("receipt"), "old-receipt");
});

test("visitor groups show the last matching action across visits and paginate without splitting a browser", async () => {
  const visitorId = crypto.randomUUID();
  const first = { id: crypto.randomUUID(), visitorId, entryPage: "home", medium: "search", channel: "google", step: 1 };
  const repeat = { ...first, id: crypto.randomUUID(), channel: "naver" };
  const other = { ...first, id: crypto.randomUUID(), visitorId: crypto.randomUUID() };
  const send = (visit, name = "listing_view") => post("/api/events", {
    ...validEvent, name, version: 2, id: crypto.randomUUID(), listingId: "return1", visit,
  });
  assert.equal((await send({ ...first, visitorId: inquiry.contact })).status, 400);
  for (const visit of [first, other, repeat]) assert.equal((await send(visit)).status, 202);
  assert.equal((await send({ ...repeat, step: 2 }, "favorite_add")).status, 202);
  const headers = { "Cf-Access-Jwt-Assertion": await jwt() };
  const read = async (params: string) => {
    const r = await runtime.dispatchFetch(host + "/api/admin/events?listing=return1&" + params, { headers });
    assert.equal(r.status, 200);
    return r.json();
  };
  const summary = await read("view=visitors");
  assert.deepEqual(summary.visitors.map(v => [v.visitorId, v.visitCount, v.actionCount, v.channel, v.name]), [
    [visitorId, 2, 3, "naver", "favorite_add"], [other.visitorId, 1, 1, "google", "listing_view"],
  ]);
  const filtered = await read("view=visitors&channel=google");
  assert.deepEqual(filtered.visitors.map(v => v.visitorId), [other.visitorId, visitorId]);
  assert.equal(filtered.visitors[1].actionCount, 1);
  assert.equal((await read("view=log&visitor=" + visitorId)).events.length, 3);
  assert.equal((await read("view=log&visitor=" + visitorId + "&visit=" + other.id)).events.length, 0);
  for (let i = 0; i < 30; i++) await send({ ...first, id: crypto.randomUUID(), visitorId: crypto.randomUUID() });
  const page1 = await read("view=visitors");
  const page2 = await read("view=visitors&before=" + page1.next);
  assert.equal(page1.visitors.length, 30);
  assert.equal(page2.visitors.length, 2);
  assert.equal(page2.next, null);
  assert.equal(new Set([...page1.visitors, ...page2.visitors].map(v => v.visitorId)).size, 32);
});

test("acquisition separates referrals, tagged campaigns and AI links from crawlers and counts converted visits", async () => {
  const headers = { "Cf-Access-Jwt-Assertion": await jwt() };
  const path = host + "/api/admin/events?view=acquisition";
  const read = async (query: string) => {
    const response = await runtime.dispatchFetch(path + query, { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  const first = {
    id: crypto.randomUUID(), visitorId: crypto.randomUUID(), channel: "external", medium: "referral",
    signal: "referral", referrerHost: "partner.example", entryPage: "home", step: 1,
  };
  const send = (visit: typeof first, page = "home") => post("/api/events", {
    id: crypto.randomUUID(), name: page === "detail" ? "listing_view" : "page_view",
    version: 2, page, listingId: page === "detail" ? otherListing : undefined, visit,
  });
  for (const invalid of [
    { referrerHost: "https://news.example/a?test" }, { referrerHost: "192.168.1.1" }, { sourceTag: inquiry.contact },
    { mediumTag: "01012345678" }, { signal: "unknown" }, { referrerHost: "login.cloudflareaccess.com" },
  ]) assert.equal((await send({ ...first, ...invalid })).status, 400);
  assert.equal((await send(first)).status, 202);
  assert.equal((await send({ ...first, step: 3 }, "detail")).status, 202);
  assert.equal((await send({ ...first, step: 2, referrerHost: "late.example" }, "inventory")).status, 202);
  const second = { ...first, id: crypto.randomUUID(), channel: "other", medium: "email", sourceTag: "partner_news",
    mediumTag: "newsletter", signal: "utm", campaign: "bcar-partner", entryPage: "detail", entryListing: otherListing };
  assert.equal((await send(second, "detail")).status, 202);
  for (const step of [2, 3]) {
    const res = await runtime.dispatchFetch(host + "/api/consultations", {
      method: "POST", body: JSON.stringify({ ...inquiry, listingId: otherListing }),
      headers: { Origin: host, "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID(),
        "X-Geo-Visit": JSON.stringify({ ...second, step }) },
    });
    assert.equal(res.status, 201);
  }
  const ai = { ...first, id: crypto.randomUUID(), channel: "gemini", medium: "ai", referrerHost: "gemini.google.com" };
  assert.equal((await send(ai)).status, 202);
  await db.prepare(`INSERT INTO events (source,event_id,schema_version,name,page,received_at,detail)
    VALUES ('agent',?,2,'agent_view','home',?,'GPTBot')`).bind(crypto.randomUUID(), Date.now()).run();

  const route = await read("&group=paths&source=partner.example");
  assert.equal(route.rows.length, 1);
  assert.equal(route.rows[0].entryPage, "home");
  assert.ok(!JSON.stringify(route).includes(first.visitorId));
  assert.deepEqual(route.rows[0].nextPages.map(p => p.page), ["inventory", "detail"]);
  assert.equal(route.totals.views, 3);
  const campaign = await read("&group=campaign&entry=detail&campaign=bcar-partner");
  assert.deepEqual([campaign.rows[0].campaign, campaign.totals.visitors, campaign.totals.visits, campaign.totals.receipts,
    campaign.totals.converted], ["bcar-partner", 1, 1, 2, 1]);
  assert.equal((await read("&group=entry&kind=email")).rows[0].entryPage, "detail");
  const byType = await read("&group=type&kind=ai");
  assert.equal(byType.totals.aiVisits, 1);
  assert.equal(byType.totals.visits, 1);
  assert.equal(byType.agents.find(item => item.agent === "GPTBot").count, 1);
  assert.equal((await read("&kind=email")).rows[0].sourceKey, "partner_news");
  assert.equal((await read("&source=late.example")).totals.visits, 0);
  for (let i = 0; i < 26; i++) {
    assert.equal((await send({ ...first, id: crypto.randomUUID(), referrerHost: "pages.example" })).status, 202);
  }
  const firstPage = await read("&group=paths&source=pages.example");
  const nextPage = await read("&group=paths&source=pages.example&page=1");
  assert.equal(firstPage.hasMore, true);
  assert.equal(firstPage.rows.length, 25);
  assert.equal(nextPage.rows.length, 1);
  assert.equal(nextPage.hasMore, false);
  const visits = [...firstPage.rows, ...nextPage.rows].map(row => row.visitId);
  assert.equal(new Set(visits).size, visits.length);
  const all = await read("");
  assert.ok(all.totals.visitors < all.totals.visits);
  for (const invalid of ["group=constructor", "entry=wrong", "channel=wrong", "kind=bad", "source=foo/path", "page=-1"]) {
    assert.equal((await runtime.dispatchFetch(path + "&" + invalid, { headers })).status, 400);
  }
  for (const secret of [inquiry.contact, inquiry.message]) assert.ok(!JSON.stringify(route).includes(secret));
});

test("email owners manage accounts while staff sessions provide scoped dashboard, inbox and push access", async t => {
  const calls: unknown[] = [];
  const production = new Miniflare(convertV4MiniflareOptions({
    modules: true, modulesRoot: temporary, scriptPath: join(temporary, "index.js"),
    cf: false, compatibilityDate: "2026-12-06",
    r2Buckets: { GEO_PUBLIC_BUCKET: "staff-test-bucket" },
    d1Databases: { GEO_DB: "00000000-0000-4000-8000-000000000045" },
    bindings: {
      ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: application, ACCESS_ADMIN_EMAILS: adminEmail,
      STAFF_AGENT_FUNCTION: "staff-assistant", STAFF_AGENT_REGION: "ap-northeast-2",
      STAFF_AGENT_ACCESS_KEY_ID: "staff-key", STAFF_AGENT_SECRET_ACCESS_KEY: "staff-secret",
      AGENT_FUNCTION: "admin-assistant", AGENT_REGION: "ap-northeast-2",
      AGENT_ACCESS_KEY_ID: "admin-key", AGENT_SECRET_ACCESS_KEY: "admin-secret",
      STAFF_PASSWORD_PEPPER: crypto.randomUUID(), GEO_PUSH_PUBLIC_KEY: "test-public-key",
      GEO_PUBLIC_ORIGIN: host, GEO_PUBLIC_LIVE: "true", GEO_INBOX_ENABLED: "true", GEO_EVENTS_ENABLED: "true",
    },
    outboundService: async request => {
      if (request.url === issuer + "/cdn-cgi/access/certs") return Response.json({ keys: [publicJwk] });
      assert.equal(request.url, "https://lambda.ap-northeast-2.amazonaws.com/2015-03-31/functions/staff-assistant/invocations");
      assert.match(request.headers.get("Authorization")!, /^AWS4-HMAC-SHA256 Credential=staff-key\//);
      assert.equal(request.headers.has("Cookie"), false);
      assert.equal(request.headers.has("Cf-Access-Jwt-Assertion"), false);
      calls.push(await request.json());
      return Response.json({ answer: "성공", source: "get_batch_status" });
    },
    serviceBindings: { ASSETS: () => new Response("not found", { status: 404 }) },
  }));
  t.after(() => production.dispose());
  const db = (await production.getBindings()).GEO_DB as D1Database;
  await migrate(db);
  const bucket = await production.getR2Bucket("GEO_PUBLIC_BUCKET");
  const prefix = "geo-public/inventory/";
  const entrypoints = {};
  for (const file of ["staff/login.html", "staff/dashboard.html", "admin.js", "admin/index.html", "admin/alerts.js", "admin/agent.js"]) {
    const key = createHash("sha256").update(file).digest("hex");
    entrypoints[file] = key;
    await bucket.put(prefix + "objects/" + key, file);
  }
  await bucket.put(prefix + "current.json", JSON.stringify({ version: 1, routes: {}, entrypoints }));
  const historical = createHash("sha256").update("retained listing").digest("hex");
  const oldPath = "cars/" + listing + "/index.html";
  const part = createHash("sha256").update(oldPath).digest("hex").slice(0,2);
  await bucket.put(prefix + "objects/" + historical, detailPage());
  const index = createHash("sha256").update("archive").digest("hex");
  await bucket.put(prefix + "objects/" + index, JSON.stringify({[listing]:[[1000,historical]]}));
  await bucket.put(prefix + "current.json", JSON.stringify({ version:1, routes:{}, entrypoints, history:{since:1,partitions:{[part]:index}} }));
  const owner = { "Cf-Access-Jwt-Assertion": await jwt() };
  const url = "/api/admin/accounts";
  const get = (path, headers = {}) => production.dispatchFetch(host + path, { headers });
  const send = (path, body, headers = {}, origin = host) => production.dispatchFetch(host + path, {
    method: "POST", headers: { ...headers, Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const user = { username: "First.Staff", password: crypto.randomUUID() };
  const login = (credentials = user) => send("/staff/login", credentials);
  const list = async () => (await (await get(url, owner)).json()).accounts;
  const signIn = async (credentials = user) => {
    const response = await login(credentials);
    assert.equal(response.status, 200);
    const header = response.headers.get("Set-Cookie")!;
    assert.match(header, /^__Host-bcar-staff=.+; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=43200$/);
    return { Cookie: header.split(";")[0] };
  };
  assert.equal(await (await get("/staff/")).text(), "staff/login.html");
  for (const path of ["/staff/admin.js", "/staff/alerts.js", "/staff/agent.js", "/staff/api/agent", "/staff/api/consultations", "/staff/api/approvals", "/staff/api/margins", url]) {
    assert.equal((await get(path)).status, 401, path);
  }
  assert.equal((await get("/staff/dashboard.html")).status, 404);
  const admin = await get("/admin/", owner);
  assert.equal(admin.status, 200);
  assert.equal(admin.headers.get("X-Robots-Tag"), "noindex, nofollow");
  assert.equal((await get("/staff/")).headers.get("X-Robots-Tag"), "noindex, nofollow");
  assert.equal((await send(url, { ...user, action: "create" })).status, 401);
  assert.equal((await send(url, { ...user, action: "create" }, owner, "https://other.test")).status, 403);
  assert.equal((await send(url, { ...user, password: "short", action: "create" }, owner)).status, 400);
  assert.equal((await send(url, { ...user, action: "create" }, owner)).status, 201);
  assert.equal((await send(url, { ...user, action: "create" }, owner)).status, 409);
  const [account] = await list();
  assert.deepEqual(Object.keys(account).sort(), ["id", "updatedAt", "username"]);
  assert.equal(account.username, "first.staff");
  const record = await db.prepare("SELECT * FROM staff_accounts").first();
  assert.equal(JSON.stringify(record).includes(user.password), false);
  assert.equal((await send("/staff/login", user, {}, "https://other.test")).status, 403);
  assert.equal((await login({ ...user, password: "wrong" })).status, 401);
  // A real visitor, an unlinked visit, an operator and the owner all browse before sign-in.
  const browser = crypto.randomUUID();
  const ownerBrowser = crypto.randomUUID();
  const viewListing = async (visitorId?: string, channel = "naver") => {
    const visit = { id: crypto.randomUUID(), visitorId, entryPage: "home", medium: "search", channel, step: 1 };
    const response = await send("/api/events", { ...validEvent, id: crypto.randomUUID(), version: 2, visit });
    assert.equal(response.status, 202);
    return visit.id;
  };
  const before = await viewListing(browser);
  await viewListing(ownerBrowser);
  await viewListing(crypto.randomUUID(), "google");
  await viewListing(undefined, "google");
  const internal = "/staff/api/internal-browser";
  const mark = { visitorId: browser };
  const report = async (q = "") => (await (await get("/api/admin/events?days=30" + q, owner)).json());
  assert.equal((await report()).status.visits, 4);
  assert.equal((await send(internal, mark)).status, 401);
  assert.equal((await send("/api/admin/internal-browser", mark)).status, 401);
  assert.equal((await send("/api/admin/internal-browser", { visitorId: ownerBrowser }, owner)).status, 200);

  const first = await signIn();
  const staffAgent = "/staff/api/agent";
  const question = { message: "최근 배치 상태" };
  assert.equal(await (await get("/staff/agent.js", first)).text(), "admin/agent.js");
  assert.deepEqual(await (await get(staffAgent, first)).json(), { enabled: true });
  assert.equal((await send(staffAgent, question, owner)).status, 401);
  assert.equal((await send("/api/admin/agent", question, first)).status, 401);
  assert.equal((await send(staffAgent, question, first, "https://other.test")).status, 403);
  assert.equal((await send(staffAgent, { ...question, agent: "admin" }, first)).status, 400);
  assert.equal((await send(staffAgent, question, { ...first, ...owner })).status, 200);
  assert.equal((await send(staffAgent, question, first)).status, 200);
  assert.deepEqual(calls, [question, question]);
  assert.equal((await get("/staff/api/listing?id=" + listing, first)).status, 200);
  assert.equal((await send(internal, mark, first, "https://other.test")).status, 403);
  assert.equal((await send(internal, { visitorId: "bad" }, first)).status, 400);
  assert.equal((await report()).status.visits, 3);
  assert.equal((await send(internal, mark, first)).status, 200);
  assert.equal((await send(internal, mark, first)).status, 200);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM analytics_admin_browsers").first("n"), 2);
  assert.equal(await (await get("/staff/", first)).text(), "staff/dashboard.html");
  assert.equal(await (await get("/staff/alerts.js", first)).text(), "admin/alerts.js");
  assert.equal((await get("/staff/api/consultations", first)).status, 200);
  assert.equal((await get("/staff/api/events", first)).status, 200);
  assert.equal((await get("/staff/api/approvals?status", first)).status, 200);
  assert.equal((await get("/admin/", first)).status, 401);
  assert.equal((await get(url, first)).status, 401);
  assert.equal((await get("/staff/api/accounts", first)).status, 404);
  const marginPath = "/staff/api/margins";
  const readBands = async () => (await (await get(marginPath, first)).json()).bands;
  const bands = await readBands();
  bands[0].domestic += 5;
  const edit = { bands, editVersion: null };
  assert.equal((await send(marginPath, edit)).status, 401);
  assert.equal((await send(marginPath, edit, first, "https://other.test")).status, 403);
  assert.equal((await send(marginPath, edit, first)).status, 200);
  assert.deepEqual(await readBands(), bands);
  assert.deepEqual((await (await get("/api/admin/margins", owner)).json()).bands, bands);
  assert.equal((await (await bucket.get("geo-public/margins.json"))!.json()).updatedBy, account.id);
  assert.equal((await send(marginPath, edit, first)).status, 409);
  assert.equal((await get("/api/admin/margins", first)).status, 401);
  const device = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const sub = { action: "subscribe", endpoint: "https://web.push.apple.com/test",
    auth: Buffer.alloc(16, 2).toString("base64url"),
    p256dh: Buffer.from(await crypto.subtle.exportKey("raw", device.publicKey)).toString("base64url") };
  assert.equal((await send("/staff/api/push", sub, first)).status, 200);
  assert.equal(await db.prepare("SELECT actor FROM consultation_push_devices").first("actor"), account.id);
  const second = await signIn();
  assert.equal((await send("/staff/logout", {}, first)).status, 200);
  assert.equal((await send(internal, mark, first)).status, 401);
  assert.equal((await send(staffAgent, question, first)).status, 401);
  await viewListing(browser);
  // A receipt attributed to an operator remains in the inbox, but not in conversions.
  const now = Date.now();
  await db.prepare(`INSERT INTO consultations(idempotency_key,receipt,listing_id,contact,message,created_at,updated_at,pending_visit,pending_step)
    VALUES('test-internal','receipt-internal','test001','fixture','fixture',?,?,?,2)`).bind(now, now, before).run();
  const summary = await report("&includeInternal=1");
  assert.equal(summary.status.visits, 2);
  assert.equal(summary.status.count, 2);
  assert.deepEqual(summary.totals, [{ name: "listing_view", count: 2 }]);
  assert.deepEqual(summary.listings, [{ listingId: listing, name: "listing_view", count: 2 }]);
  assert.deepEqual(summary.acquisition.map(a => a.channel), ["google"]);
  assert.deepEqual(summary.topSources.map(a => a.channel), ["google"]);
  const sources = await report("&view=acquisition&group=paths&includeInternal=1");
  assert.deepEqual([sources.totals.visitors, sources.totals.visits, sources.totals.receipts, sources.rows.length], [2, 2, 0, 2]);
  assert.equal((await report("&view=log&visit=" + before)).events.length, 0);
  assert.equal((await report("&view=visitors")).visitors.length, 2);
  const raw = await report("&view=log&includeInternal=1");
  assert.equal(raw.events.length, 6);
  assert.equal(raw.events.filter(e => e.internal).length, 4);
  assert.equal((await report("&view=visitors&includeInternal=1")).visitors.filter(v => v.internal).length, 2);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM events").first("n"), 6);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM visits").first("n"), 5);
  assert.equal((await (await get("/api/admin/consultations", owner)).json()).consultations.length, 1);
  assert.equal((await get("/staff/api/consultations", first)).status, 401);
  assert.equal((await get("/staff/api/listing?id=" + listing, first)).status, 401);
  assert.equal((await get("/staff/api/consultations", second)).status, 200);
  const changed = { ...user, password: crypto.randomUUID() };
  assert.equal((await send(url, { ...account, ...changed, action: "reset" }, owner)).status, 200);
  assert.equal((await get("/staff/api/consultations", second)).status, 401);
  assert.equal((await send(marginPath, edit, second)).status, 401);
  assert.equal((await send(staffAgent, question, second)).status, 401);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM consultation_push_devices").first("n"), 0);
  assert.equal((await login()).status, 401);
  const third = await signIn(changed);
  assert.equal((await send(url, { ...account, action: "delete" }, owner)).status, 409);
  await db.prepare("UPDATE staff_sessions SET expires_at=0").run();
  assert.equal((await get("/staff/api/consultations", third)).status, 401);
  const last = await signIn(changed);
  assert.equal((await send(url, { ...(await list())[0], action: "delete" }, owner)).status, 200);
  assert.equal((await get("/staff/api/consultations", last)).status, 401);
  assert.equal((await list()).length, 0);
  for (let i = 0; i < 8; i++) assert.equal((await login(changed)).status, 401);
  assert.equal((await login(changed)).status, 429);
  assert.equal((await get("/admin/", owner)).status, 200);
});

function detailPage() {
  const schema = { brand: { name: "BMW" }, offers: { price: 20000000, priceCurrency: "KRW" }, model: "차량<예시>" };
  return '<script type="application/ld+json">' + JSON.stringify(schema).replaceAll("<", "\\u003c") +
    '</script><p class="detail-price">2,000<small>만 원</small></p>';
}

test("saving margins changes existing HTML, offers, search and pagination without republishing", async () => {
  const app = productionRuntime();
  try {
    const bucket = await app.getR2Bucket("GEO_PUBLIC_BUCKET");
    const prefix = "geo-public/inventory/";
    const card = readFileSync(new URL("../../src/main/resources/templates/card.html", import.meta.url), "utf8");
    const rows = [
      { name: "현대 아반떼", price: 2000 }, { name: "BMW 3시리즈", price: 2000 },
      { name: "벤츠 E", price: 2001 }, { name: "기아 K5", price: 5000 }, { name: "기아 K9", price: 5001 },
      { name: "포르쉐 911", price: 10000 }, { name: "렉서스 LS", price: 10001 }, { name: "미분류 모델", price: 1200 },
    ];
    const cards = rows.slice(0, 2).map(row => card.replace("{{discovery}}", "").replace("{{reason}}", "").replace("{{keywords}}", row.name)
      .replace("{{priceRaw}}", String(row.price)).replace("{{price}}", "2,000")).join("");
    const files = {
      "_geo-themes/first-car/catalog.json": JSON.stringify(rows),
      "_geo-themes/first-car/index.html": '<body data-margin-version="default"><h1>경차</h1><span data-price-bound>2대</span>' +
        '<section data-price-bound>' + cards + '</section></body>',
      "index.html": cards, "cars/index.html": cards, "cars/test001/index.html": detailPage(),
      "cars/pages/2.json": JSON.stringify(rows), "cars/catalog.json": JSON.stringify(rows),
    };
    const entrypoints: Record<string, string> = {};
    for (const [name, text] of Object.entries(files)) {
      const hash = createHash("sha256").update(text).digest("hex");
      entrypoints[name] = hash;
      await bucket.put(prefix + "objects/" + hash, text, { httpMetadata: {
        contentType: name.endsWith(".json") ? "application/json" : "text/html; charset=utf-8",
      }});
    }
    const pointer = JSON.stringify({ version: 1, routes: {}, entrypoints });
    await bucket.put(prefix + "current.json", pointer);
    const headers = { "Cf-Access-Jwt-Assertion": await jwt() };
    const path = host + "/api/admin/margins";
    const read = async () => (await app.dispatchFetch(path, { headers })).json() as Promise<{
      bands: { maxPrice: number; domestic: number; imported: number }[]; editVersion: string | null;
    }>;
    const save = (bands: unknown, editVersion: string | null, origin = host) => app.dispatchFetch(path, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ bands, editVersion }),
    });
    const check = async (prices: number[]) => {
      for (const page of ["/", "/cars/", "/cars/index.html"]) {
        const response = await app.dispatchFetch(host + page);
        assert.equal(response.headers.get("Cache-Control"), "private, no-store");
        const html = await response.text();
        assert.deepEqual([...html.matchAll(/data-price="(\d+)"/g)].map(m => Number(m[1])), prices.slice(0, 2));
        assert.deepEqual([...html.matchAll(/class="price">([\d,]+)</g)].map(m => Number(m[1].replaceAll(",", ""))), prices.slice(0, 2));
      }
      for (const page of ["/cars/test001/", "/cars/test001/index.html"]) {
        const html = await (await app.dispatchFetch(host + page)).text();
        assert.ok(html.includes('class="detail-price">' + prices[1].toLocaleString("ko-KR") + "<small>만 원</small>"), html);
        assert.deepEqual([...html.matchAll(/"price":(\d+)/g)].map(m => Number(m[1])), [prices[1] * 10000]);
        assert.ok(!html.includes("<예시>"));
      }
      for (const page of ["/cars/catalog.json", "/cars/pages/2.json", "/cars/themes/first-car/catalog.json"]) {
        const result = await app.dispatchFetch(host + page);
        assert.equal(result.headers.get("Cache-Control"), "private, no-store");
        assert.deepEqual(await result.json(), rows.map((row, i) => ({...row, price: prices[i]})));
      }
    };
    assert.equal((await app.dispatchFetch(path)).status, 401);
    assert.equal((await app.dispatchFetch(path, {method: "POST"})).status, 401);
    const { bands, editVersion } = await read();
    assert.equal(editVersion, null);
    const theme = host + "/cars/themes/first-car/";
    assert.equal((await app.dispatchFetch(host + "/_geo-themes/first-car/catalog.json")).status, 404);
    assert.equal((await app.dispatchFetch(host + "/cars/themes/unknown/catalog.json")).status, 404);
    assert.equal((await app.dispatchFetch(theme + "catalog.json")).headers.get("X-Robots-Tag"), "noindex, nofollow");
    const canonical = await app.dispatchFetch(theme);
    assert.equal(canonical.status, 200);
    assert.equal(canonical.headers.get("X-Robots-Tag"), null);
    const visible = await canonical.text();
    assert.equal(visible.match(/data-price="2000"/g)?.length, 2);
    assert.equal(visible.match(/class="price">2,000</g)?.length, 2);
    assert.ok(visible.includes("2대") && !visible.includes("data-margin-version"));
    assert.equal((await app.dispatchFetch(theme + "index.html")).status, 404);
    assert.equal((await app.dispatchFetch(host + "/_geo-themes/first-car/index.html")).status, 404);
    assert.equal((await app.dispatchFetch(host + "/cars/themes/not-a-theme/")).status, 404);
    assert.equal((await app.dispatchFetch(theme.slice(0, -1), { redirect: "manual" })).status, 308);
    await check(rows.map(row => row.price));
    assert.equal((await save(bands, null, "https://foreign.test")).status, 403);
    for (const bad of [{domestic: -1}, {imported: 0.1}, {domestic: "3"}, {maxPrice: 5000}, {maxPrice: 0}]) {
      assert.equal((await save([{ ...bands[0], ...bad }, ...bands.slice(1)], null)).status, 400);
    }
    assert.equal((await save([], null)).status, 400);
    const edited = [{ maxPrice: 2000, domestic: 0, imported: 75 },
      { maxPrice: 5001, domestic: 30, imported: 65 }, { maxPrice: 10000, domestic: 55, imported: 80 }];
    assert.equal((await save(edited, null)).status, 200);
    assert.equal((await save(bands, null)).status, 409);
    const stale = await (await app.dispatchFetch(theme)).text();
    assert.ok(stale.includes("경차") && !stale.includes("2대") && !stale.includes("data-price") && !stale.includes("만 원"), stale);
    await check([2000, 2075, 2066, 5030, 5031, 10080, 10001, 1200]);
    const editedVersion = (await read()).editVersion;
    assert.equal((await save(bands, editedVersion)).status, 200);
    await check(rows.map(row => row.price));
    assert.equal((await save(edited, editedVersion)).status, 409);
    assert.equal(await (await bucket.get(prefix + "current.json"))!.text(), pointer);
    assert.equal(await bucket.get("geo-public/approvals.json"), null);
    assert.equal((await app.dispatchFetch(host + "/geo-public/margins.json")).status, 404);
    await bucket.put("geo-public/margins.json", '{"version":1,"bands":[]}');
    assert.equal((await app.dispatchFetch(host + "/cars/")).status, 503);
    assert.equal((await app.dispatchFetch(host + "/cars/catalog.json")).status, 503);
  } finally {
    await app.dispose();
  }
});
test("admin detail uses time-specific private history and only that listing's photos after withdrawal", async t => {
  const app = productionRuntime();
  t.after(() => app.dispose());
  const bucket = await app.getR2Bucket("GEO_PUBLIC_BUCKET");
  const prefix = "geo-public/inventory/";
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const store = async (body: string) => {
    await bucket.put(prefix + "objects/" + digest(body), body);
    return digest(body);
  };
  const id = "v" + "b".repeat(21);
  const path = "cars/" + id + "/index.html";
  const part = digest(path).slice(0,2);
  const photo = digest("approved");
  const photo2 = digest("other");
  await bucket.put("assets/sha256/" + photo.slice(0,2) + "/" + photo, "approved");
  await bucket.put("assets/sha256/" + photo2.slice(0,2) + "/" + photo2, "other");
  const page = (title: string, file: string) => '<html><head><meta name="robots" content="index,follow"><script src="../../app.js"></script></head>' +
    '<body><header class="site-header"></header><main><h1>' + title + '</h1>' + detailPage() +
    '<div class="detail-visual"><img class="vehicle-image" src="../../photos/' + file + '.jpg"></div>' +
    '<button data-consult>구매 상담</button><dialog>신청</dialog></main></body></html>';
  const sale = await store('<body class="seller disclosure"><dl><div><dt>판매상사</dt><dd>이전 상사</dd></div></dl></body>');
  const frame = '<iframe class="trade-info" src="../../cars/disclosures/' + sale + '.html"></iframe>';
  const first = await store(page("초기 정보" + frame,photo));
  const second = await store(page("수정 정보",photo2));
  const archive = await store(JSON.stringify({[id]: [[2000,first],[4000,second]]}));
  const history = {since:1000, partitions:{[part]:archive}};
  await bucket.put(prefix + "current.json", JSON.stringify({version:1, routes:{}, history}));
  const headers = { "Cf-Access-Jwt-Assertion": await jwt() };
  const read = (path:string) => app.dispatchFetch(host + path, {headers});
  const endpoint = "/api/admin/listing?id=" + id;
  for (const suffix of ["","&photo=0"]) {
    assert.equal((await app.dispatchFetch(host + endpoint + suffix)).status,401);
    assert.equal((await app.dispatchFetch(host + "/staff/api/listing?id=" + id + suffix)).status,401);
  }
  for (const path of ["/cars/" + id + "/","/photos/" + photo + ".jpg","/objects/" + first,"/history/" + id]) {
    assert.equal((await read(path)).status,404);
  }
  const margins = await (await read("/api/admin/margins")).json();
  margins.bands[0].imported = 400;
  const save = await app.dispatchFetch(host + "/api/admin/margins", {method:"POST", headers:{...headers, Origin:host,
    "Content-Type":"application/json"},body:JSON.stringify({bands:margins.bands,editVersion:null})});
  assert.equal(save.status,200);
  const response = await read(endpoint + "&at=1500");
  assert.equal(response.status,200);
  assert.equal(response.headers.get("X-Robots-Tag"),"noindex, nofollow");
  assert.match(response.headers.get("Cache-Control")!, /no-store/);
  const html = await response.text();
  assert.match(html,/초기 정보/);
  assert.match(html,/판매상사.*이전 상사/);
  assert.doesNotMatch(html,/<iframe/);
  assert.doesNotMatch(await (await read(endpoint)).text(),/이전 상사/);
  assert.match(html,/공개 종료/);
  assert.match(html,/2,000/);
  assert.match(html,/photo=0/);
  assert.doesNotMatch(html,/수정 정보|2,400|<script|구매 상담|<dialog|src="..\/..\/photos/);
  assert.match(await (await read(endpoint + "&at=2000")).text(),/수정 정보/);
  assert.match(await (await read(endpoint)).text(),/수정 정보/);
  assert.match(await (await read(endpoint + "&at=999")).text(),/보관 전/);
  assert.equal(await (await read(endpoint + "&at=1500&photo=0")).text(),"approved");
  assert.equal(await (await read(endpoint + "&photo=0")).text(),"other");
  for (const suffix of ["&photo=1", "&photo=" + photo2, "&photo=../test"]) {
    assert.equal((await read(endpoint + suffix)).status,404);
  }
  assert.equal((await read(endpoint + "&at=invalid")).status,400);
  assert.equal((await read("/api/admin/listing?id=v0000000")).status,404);
  const active = await store(JSON.stringify({[path]:first}));
  await bucket.put(prefix + "current.json",JSON.stringify({version:1,routes:{[part]:active},history}));
  assert.match(await (await read(endpoint)).text(),/2,400/);
  assert.match(await (await read(endpoint + "&at=3500")).text(),/수정 정보/);
  assert.match(await (await read(endpoint)).text(),/현재 공개 중/);
});


test("theme and pick traffic only credits the matching car after the click", async () => {
  const visit = { id: crypto.randomUUID(), channel: "direct", medium: "unknown", entryPage: "home" };
  const send = (detail: string, step: number, car?: string) => post("/api/events", {
    version: 2, id: crypto.randomUUID(), visit: { ...visit, step }, page: "home", detail,
    name: car ? "listing_click" : "navigation", listingId: car,
  });
  assert.equal((await send("theme_seen:unexpected", 1)).status, 400);
  assert.equal((await send("theme_seen:first-car", 1)).status, 202);
  assert.equal((await send("theme_click:first-car", 2)).status, 202);
  assert.equal((await send("pick_seen:first-car", 3)).status, 202);
  assert.equal((await send("pick:first-car", 4, otherListing)).status, 202);
  assert.equal((await send("pick:first-car", 5, otherListing)).status, 202);
  assert.equal((await send("pick:weekend-suv", 6, listing)).status, 202);
  assert.equal((await send("pick:work-porter", 8, otherListing)).status, 202);
  await db.prepare(`INSERT INTO events (source,event_id,schema_version,name,page,listing_id,visit_id,step,received_at)
    VALUES ('server',?,2,'consultation_received','receipt',?,?,7,?)`)
    .bind(crypto.randomUUID(), otherListing, visit.id, Date.now()).run();
  const headers = { "Cf-Access-Jwt-Assertion": await jwt() };
  const result = await (await runtime.dispatchFetch(host + "/api/admin/events?days=7", { headers })).json();
  assert.deepEqual(result.discovery[0], {
    theme: "first-car", impressions: 1, clicks: 1, pickImpressions: 1, pickClicks: 2, receipts: 1,
  });
  assert.deepEqual(result.discovery.map(row => row.receipts), [1, 0, 0]);
});

test("bursts are bounded, idempotent, and count actions in all reports", async t => {
  const app = productionRuntime();
  t.after(() => app.dispose());
  const db = (await app.getBindings<{ GEO_DB: D1Database }>()).GEO_DB;
  await migrate(db);
  const event = { name: "photo_change", page: "detail", listingId: listing, lastPhoto: 4, actionCount: 7,
    id: crypto.randomUUID(), version: 2, visit: { id: crypto.randomUUID(), step: 1, entryPage: "detail",
      entryListing: listing, channel: "direct", medium: "unknown" } };
  const send = async changes => (await app.dispatchFetch(host + "/api/events", {
    method: "POST", headers: { Origin: host, "Content-Type": "application/json" },
    body: JSON.stringify({ ...event, ...changes }),
  })).status;
  for (const invalid of [{name:"consultation_submit"}, { actionCount: 51 }, { actionCount: -1 }, { actionCount: 1.5 },
    { lastPhoto: "4" }, { name: "listing_view", lastPhoto: undefined }]) assert.equal(await send(invalid), 400);
  assert.equal(await send({}), 202);
  assert.equal(await send({}), 202);
  assert.equal(await send({ id: crypto.randomUUID(), name: "filter_change", listingId: undefined, page: "inventory",
    lastPhoto: undefined, detail: "suv", actionCount: 3, visit: { ...event.visit, step: 2 } }), 202);
  const headers = { "Cf-Access-Jwt-Assertion": await jwt() };
  const get = async (q = "") => (await app.dispatchFetch(host + "/api/admin/events" + q, { headers })).json();
  const report = await get();
  assert.equal(report.status.count, 10);
  assert.deepEqual(report.totals, [{name: "filter_change", count: 3}, {name: "photo_change", count: 7}]);
  assert.equal(report.listings[0].count, 7);
  assert.equal((await get("?view=visitors")).visitors[0].actionCount, 10);
  const events = (await get("?view=log&visit=" + event.visit.id)).events;
  assert.equal(events.length, 2);
  assert.equal(events[0].lastPhoto, 4);
  assert.equal(events[1].detail, "suv");
});

test("custom KST dates combine D1, live and R2 by exact day, even after raw block expiry", async t => {
  const app = productionRuntime(true);
  t.after(() => app.dispose());
  const { GEO_DB: db, GEO_CRAWLERS } = await app.getBindings();
  await migrate(db);
  const stub = GEO_CRAWLERS.getByName("public-v1");
  const bucket = await app.getR2Bucket("ARCHIVE");
  const headers = { "Cf-Access-Jwt-Assertion": await jwt() };
  const read = (q: string) => app.dispatchFetch(host + "/api/admin/events?" + q, {headers});
  const get = async (q: string) => (await read(q)).json();
  const start = Date.parse("2024-12-31T00:00:00+09:00");
  const day = 86400000;
  const range = "from=2024-12-31&to=2024-12-31";
  for (const q of ["from=2024-01-01", "to=2024-01-01", "from=2024-12-31&to=2024-12-01",
    "from=2024-02-30&to=2024-03-31", range + "&days=7", "from=2024-01-01&to=2999-01-01"]) {
    assert.equal((await read(q)).status, 400, q);
  }
  assert.equal((await app.dispatchFetch(host + "/api/admin/events?" + range)).status, 401);
  for (let i = 0; i < 35; i++) await stub.at(start, "GPTBot", listing);
  for (let i = 1; i <= 23; i++) await stub.at(start + i * 900000, "Googlebot", otherListing);
  await stub.at(start + day - 1, "GPTBot");
  await stub.at(start + day, "GPTBot", otherListing);
  for (let i = 0; i < 4; i++) await stub.at(start + 2 * day);
  await stub.at(Date.now());
  assert.deepEqual(await stub.log(start, start + 2 * day, null, null, [], 1), []);
  await stub.record("GPTBot", "detail", listing);
  await db.prepare(`INSERT INTO events(source,event_id,schema_version,name,page,detail,received_at)
    VALUES('agent',?,2,'agent_view','home','GPTBot',?)`).bind(crypto.randomUUID(), start).run();
  await bucket.put("v1/legacy/d1-a.ndjson.gz", "legacy D1 duplicate must never be added twice");
  const summary = await get(range);
  assert.equal(summary.since, start);
  assert.equal(summary.until, start + day);
  assert.equal(summary.status.count, 60);
  assert.equal(summary.status.lastReceivedAt, start + day - 1);
  assert.deepEqual(summary.agents, [
    {agent:"GPTBot", count:37, listings:35}, {agent:"Googlebot", count:23, listings:23},
  ]);
  assert.deepEqual((await get(range + "&view=acquisition")).agents, summary.agents);
  assert.equal((await get("from=2024-12-31&to=2025-01-01")).status.count, 61);
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  assert.equal((await get("from=2024-12-31&to=" + today)).status.count, 62);
  assert.equal((await get("days=30")).status.count, 1);
  const mixed = await get("from=2024-12-31&to=" + today + "&view=log&name=agent:GPTBot&export=1");
  assert.equal(mixed.events.length, 39);
  assert.equal(mixed.events[0].listingId, listing);
  assert.equal(mixed.events[1].listingId, otherListing);
  assert.equal(mixed.events.at(-1).id, 1);
  const all = async (filters: string) => {
    const rows = [];
    let before = "";
    for (let i = 0; i < 10; i++) {
      const page = await get(range + "&view=log" + filters + before);
      assert.ok(!page.crawlerUnavailable);
      rows.push(...page.events);
      if (!page.next) return rows;
      before = "&before=" + page.next;
    }
    assert.fail("history did not terminate");
  };
  const events = await all("");
  assert.equal(events.length, 60);
  assert.equal(new Set(events.map(row => row.id)).size, 60);
  assert.equal(events.at(-1).id, 1);
  assert.deepEqual(await all("&export=1"), events);
  assert.equal((await all("&listing=" + listing)).length, 35);
  assert.equal((await all("&name=agent:GPTBot")).length, 37);
  assert.equal((await all("&name=agent:Googlebot&listing=" + listing)).length, 0);
  assert.equal((await all("&name=chatgpt_view")).length, 0);
  const firstKey = (await bucket.list({prefix:"v1/2024-12-30/"})).objects[0].key;
  await bucket.delete(firstKey);
  assert.equal((await get(range + "&view=log&listing=" + listing)).crawlerUnavailable, true);
  await bucket.delete("reports/v1/years/2024.json");
  assert.equal((await get(range)).crawlerUnavailable, true);
});

test("only Access administrators can send bounded same-origin questions to the private admin agent", async () => {
  const adminHost = "https://admin.chakeycatch.com";
  const endpoint = adminHost + "/api/admin/agent";
  const key = "test-only";
  const id = "abf334d0-526e-4a94-b8bf-d0323cd65dd7";
  const calls: unknown[] = [];
  const app = new Miniflare(convertV4MiniflareOptions({
    modules: true, modulesRoot: temporary, scriptPath: join(temporary, "index.js"),
    cf: false, compatibilityDate: "2026-12-06",
    r2Buckets: { GEO_PUBLIC_BUCKET: "public-agent-test" },
    d1Databases: { GEO_DB: "00000000-0000-4000-8000-000000000009" },
    bindings: {
      ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: application, ACCESS_ADMIN_EMAILS: adminEmail,
      GEO_PUBLIC_ORIGIN: "https://bcarmotors.com", GEO_CHAKEY_MODE: "live", GEO_PUBLIC_LIVE: "true", AGENT_FUNCTION: "test-agent",
      AGENT_ACCESS_KEY_ID: key, AGENT_SECRET_ACCESS_KEY: "secret", AGENT_REGION: "ap-northeast-2",
    },
    outboundService: async request => {
      if (request.url === issuer + "/cdn-cgi/access/certs") return Response.json({ keys: [publicJwk] });
      assert.equal(request.url, "https://lambda.ap-northeast-2.amazonaws.com/2015-03-31/functions/test-agent/invocations");
      assert.match(request.headers.get("Authorization")!, /^AWS4-HMAC-SHA256 Credential=test-only\//);
      assert.equal(request.headers.has("Cf-Access-Jwt-Assertion"), false);
      const body = await request.json();
      calls.push(body);
      if (body.message === "fail") {
        return Response.json({ answer: "private" }, { headers: { "X-Amz-Function-Error": "Unhandled" } });
      }
      return Response.json({ answer: "성공", source: "get_batch_status", jobId: id, extra: "private" });
    },
  }));
  try {
    const headers = { "Cf-Access-Jwt-Assertion": await jwt(), "Content-Type": "application/json", Origin: adminHost };
    const ask = (value: unknown, h = headers) => app.dispatchFetch(endpoint, {
      method: "POST", body: JSON.stringify(value), headers: h,
    });
    assert.equal((await app.dispatchFetch(endpoint)).status, 401);
    assert.equal((await app.dispatchFetch("https://chakeycatch.com/api/admin/agent", { headers })).status, 404);
    assert.equal((await ask({ message: "조회" }, { ...headers, "Cf-Access-Jwt-Assertion": await jwt("staff@example.test") })).status, 403);
    assert.equal((await ask({ message: "조회" }, { ...headers, Origin: "https://other.test" })).status, 403);
    for (const malformed of [{}, { message: " " }, { message: "a".repeat(501) },
      { message: "ok", jobId: "bad" }, { message: "ok", tool: "run_batch" }]) {
      assert.equal((await ask(malformed)).status, 400);
    }
    assert.equal((await ask({ message: "a".repeat(5000) })).status, 413);
    assert.deepEqual(await (await app.dispatchFetch(endpoint, { headers })).json(), { enabled: true });
    assert.equal(calls.length, 0);
    const response = await ask({ message: " 배치 상태 ", jobId: id });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control")!, /no-store/);
    assert.deepEqual(await response.json(), { answer: "성공", source: "get_batch_status", jobId: id });
    assert.deepEqual(calls, [{ message: "배치 상태", jobId: id }]);
    const failure = await ask({ message: "fail" });
    assert.equal(failure.status, 502);
    assert.deepEqual(await failure.json(), { error: "lookup_failed" });
  } finally {
    await app.dispose();
  }
});

test("master issues an invitation, binds the first verified subject and revokes existing sessions immediately", async t => {
  const admin = "https://admin.chakeycatch.com";
  const old = "https://bcarmotors.com";
  const release = "a".repeat(64);
  const app = productionRuntime(false, old, "live", {
    GEO_PLATFORM_RBAC: "true", ACCESS_ADMIN_AUD: "dedicated", GEO_ADMIN_RELEASE: release,
    GEO_INVENTORY_ENABLED: "true", GEO_PARTNER_ENABLED: "true", GEO_INVENTORY_VALIDITY_MS: "3600000",
  });
  t.after(() => app.dispose());
  const db = (await app.getBindings()).GEO_DB as D1Database;
  await migrate(db);
  const master = crypto.randomUUID();
  const bootstrap = db.prepare(readFileSync("operations/bootstrap-master.sql", "utf8"));
  assert.equal(await bootstrap.bind(issuer, master).first("role"), "master");
  assert.equal(await bootstrap.bind(issuer, crypto.randomUUID()).first(), null);
  await assert.rejects(db.prepare("UPDATE platform_accounts SET state='suspended'").run(), /last_master/);
  const bucket = await app.getR2Bucket("GEO_PUBLIC_BUCKET");
  const page = '<a id="account-admin" href="/admin/accounts.html">계정</a>';
  const html = { httpMetadata: { contentType: "text/html; charset=utf-8" } };
  const hash = createHash("sha256").update(page).digest("hex");
  await bucket.put("geo-public/inventory/objects/" + hash, page, html);
  await bucket.put("geo-public/inventory/current.json", JSON.stringify({
    version: 1, routes: {}, entrypoints: { "admin/index.html": hash },
  }));
  await bucket.put("geo-public/admin/" + release + "/admin/platform-admins.html", "operators", html);
  const token = (sub: string, email: string, age = 0) => new SignJWT({ email, type: "app" })
    .setProtectedHeader({ alg: "RS256", kid: publicJwk.kid }).setIssuer(issuer).setSubject(sub)
    .setAudience("dedicated").setIssuedAt(Math.floor(Date.now() / 1000) - age).setExpirationTime("1h").sign(privateKey);
  const call = (path: string, jwt: string, method = "GET", body?: unknown, origin = admin) =>
    app.dispatchFetch(admin + path, {
      method, headers: { "Cf-Access-Jwt-Assertion": jwt, Origin: origin, "Content-Type": "application/json", Accept: "text/html" },
      body: JSON.stringify(body),
    });
  const api = "/api/admin/platform-admins";
  const screen = "/admin/platform-admins.html";
  const owner = await token(master, adminEmail);
  const operator = crypto.randomUUID();
  const email = "operator@example.test";
  const input = { name: "관리자", email: email.toUpperCase(), reason: "검수" };
  const stale = await token(operator, email, 60);
  assert.equal((await call(api, await jwt())).status, 401);
  assert.equal((await call(api, await token(crypto.randomUUID(), adminEmail))).status, 403);
  assert.match(await (await call("/admin/", owner)).text(), /href="\/admin\/platform-admins.html"/);
  assert.equal(await (await call(screen, owner)).text(), "operators");
  assert.equal((await call(api, owner, "POST", input, old)).status, 403);
  assert.equal((await call(api, await token(master, adminEmail, 901), "POST", input)).status, 401);
  assert.equal((await call(api, owner, "POST", { ...input, email: adminEmail })).status, 409);
  assert.equal((await call(api, owner, "POST", { ...input, role: "master" })).status, 400);
  const issued = await call(api, owner, "POST", input);
  assert.equal(issued.status, 201);
  const { id } = await issued.json();
  const item = api + "/" + id;
  assert.equal((await call(api, owner, "POST", input)).status, 409);
  const state = async () => (await (await call(api, owner)).json()).admins[0].state;
  assert.equal(await state(), "pending");
  assert.match(await (await call("/admin/", stale)).text(), /로그아웃 후 다시 인증/);
  // JWT timestamps have one-second precision. Wait until a fresh token postdates the grant.
  const freshLogin = async () => {
    await new Promise(resolve => setTimeout(resolve, 1020 - Date.now() % 1000));
    return token(operator, email);
  };
  const login = await freshLogin();
  const inbox = "/api/admin/consultations";
  const inventory = "/api/admin/inventory";
  assert.equal((await call(inventory, login)).status, 403);
  assert.equal((await call(inbox, login)).status, 403);
  assert.equal(await state(), "pending");
  const dashboard = await call("/admin/", login);
  assert.equal(dashboard.status, 200);
  assert.doesNotMatch(await dashboard.text(), /\/admin\/accounts\.html/);
  assert.equal(await state(), "active");
  assert.equal((await call(inbox, login)).status, 200);
  for (const path of [api, item, screen, "/admin/accounts.html", "/api/admin/accounts"]) {
    assert.equal((await call(path, login)).status, 403, path);
  }
  assert.equal((await call("/admin/", await token(crypto.randomUUID(), email))).status, 403);
  assert.equal((await call(inbox, await token(operator, adminEmail))).status, 403);
  for (const actor of [id, email]) {
    await db.prepare("INSERT INTO consultation_push_devices(endpoint,actor,p256dh,auth,last_id) VALUES (?,?,'k','a',0)")
      .bind(crypto.randomUUID(), actor).run();
  }
  // Exercise both real Pages entry points with local Access keys and a synthetic dealer.
  const site = "https://chakeycatch.com";
  const partner = "/api/partner/inventory";
  assert.equal((await app.dispatchFetch(site + inventory)).status, 404);
  assert.equal((await app.dispatchFetch(admin + partner)).status, 404);
  assert.equal((await app.dispatchFetch(site + partner)).status, 401);
  assert.equal((await app.dispatchFetch(admin + inventory)).status, 401);
  await db.batch([
    db.prepare("INSERT INTO dealerships VALUES ('shop','city','sample','41461','active')"),
    db.prepare("INSERT INTO partner_users VALUES ('user','active')"),
    db.prepare("INSERT INTO dealership_memberships(id,dealership_id,user_id,role,state) VALUES ('owner','shop','user','owner','pending')"),
    db.prepare("UPDATE dealership_memberships SET state='active',verified_by=(SELECT id FROM platform_accounts WHERE role='master') WHERE id='owner'"),
  ]);
  const cookie = (await issuePartnerSession(db, { userId:"user", verifiedAt:Date.now() }, "owner")).split(";")[0];
  const usePartner = (body?: unknown, origin=site) => app.dispatchFetch(site+partner, {
    method: body ? "POST" : "GET", body: JSON.stringify(body),
    headers: { Cookie:cookie, Origin:origin, "Content-Type":"application/json", "X-Chakey-Request":"partner" }
  });
  const binding = { action:"bind", bindingId:"link", source:"carmodoo", externalAgency:"source",
    dealershipId:"shop", contactRef:"contact", evidenceRef:"proof", expiresMs:Date.now()+3600000 };
  assert.equal((await usePartner(binding)).status,403);
  assert.equal((await call(inventory, login, "POST", binding, old)).status,403);
  assert.equal((await call(inventory, login, "POST", binding)).status,200);
  const register = { action:"register", requestId:crypto.randomUUID(), bindingId:"link", ownerAgencyKey:"source",
    externalId:"stock", presentation:"A1001", plate:"00가1001", regionCode:"41461", assignedId:null,
    trade:"direct", confirmed:true, priceManwon:1200 };
  assert.equal((await call(inventory, owner, "POST", register)).status,403);
  assert.equal((await usePartner(register,old)).status,403);
  const created = await usePartner(register);
  assert.equal(created.status,200);
  const stock = await created.json();
  assert.equal(stock.state,"pending");
  const review = await (await call(inventory, login)).json();
  assert.equal(review.rows[0].listingId,stock.listingId);
  assert.equal(review.rows[0].untilMs-review.rows[0].confirmedMs,3600000);
  const block = {action:"block",reasonRef:"case1",requestId:crypto.randomUUID(),listingId:stock.listingId,version:stock.version};
  assert.equal((await usePartner(block)).status,403);
  assert.equal((await call(inventory, login, "POST", block)).status,200);
  assert.equal((await (await usePartner()).json()).rows[0].state,"blocked");
  await db.prepare("UPDATE dealership_memberships SET state='suspended' WHERE id='owner'").run();
  assert.equal((await usePartner()).status,401);
  const suspend = { action: "suspend", version: 1, reason: "휴직" };
  assert.equal((await call(item, login, "PATCH", suspend)).status, 403);
  assert.equal((await call(item, owner, "PATCH", suspend)).status, 200);
  assert.equal((await call(item, owner, "PATCH", suspend)).status, 409);
  assert.equal(await state(), "suspended");
  assert.equal((await call(inventory, login)).status, 403);
  assert.equal((await call(inbox, login)).status, 403);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM consultation_push_devices").first("n"), 0);
  assert.equal((await call(item, owner, "PATCH", { action: "restore", version: 2, reason: "복귀" })).status, 200);
  assert.equal((await call(inbox, login)).status, 401);
  assert.equal((await call(inventory, login)).status, 401);
  assert.equal((await call(inbox, await freshLogin())).status, 200);
  const changes = (await (await call(item, owner)).json()).history;
  assert.deepEqual(changes.map(v => [v.version, v.action, v.byMe]), [[3,"restore",1], [2,"suspend",1], [1,"issue",1]]);
});

test("enabling partners preserves staff tools without exposing dealer receipts, listings or traffic", async t => {
  const admin = "https://admin.chakeycatch.com";
  const app = productionRuntime(false, "https://bcarmotors.com", "live", {
    GEO_PLATFORM_RBAC: "true", GEO_PARTNER_ENABLED: "true", GEO_INVENTORY_ENABLED: "true",
  });
  t.after(() => app.dispose());
  const db = (await app.getBindings()).GEO_DB as D1Database;
  await migrate(db);
  await db.prepare("INSERT INTO platform_accounts VALUES ('root',?,'local-test-user','master','active',NULL)").bind(issuer).run();
  const user = { username: "staff.test", password: crypto.randomUUID() };
  const post = (path: string, body: unknown, extra = {}) => app.dispatchFetch(admin + path, {
    method: "POST", headers: { Origin: admin, "Content-Type": "application/json", ...extra }, body: JSON.stringify(body),
  });
  const owner = { "Cf-Access-Jwt-Assertion": await jwt() };
  assert.equal((await post("/api/admin/accounts", { ...user, action: "create" }, owner)).status, 201);
  const login = await post("/staff/login", user);
  assert.equal(login.status, 200);
  const headers = { Cookie: login.headers.get("Set-Cookie")!.split(";")[0] };
  const get = (path: string) => app.dispatchFetch(admin + "/staff/api/" + path, { headers });
  for (const path of ["agent", "margins", "approvals?status", "events", "consultations"]) {
    assert.equal((await get(path)).status, 200, path);
  }
  for (const path of ["inventory", "dealerships", "accounts", "platform-admins"]) {
    assert.equal((await get(path)).status, 404);
    assert.equal((await app.dispatchFetch(admin + "/api/admin/" + path, { headers })).status, 401);
  }
  assert.equal((await app.dispatchFetch("https://chakeycatch.com/api/partner/me", { headers })).status, 401);
  await db.prepare("INSERT INTO dealerships VALUES('x','city','test','41461','active')").run();
  await db.prepare("INSERT INTO partner_listings VALUES('dealer1','x',NULL,'41461','11가2345',1,'published')").run();
  const now = Date.now();
  const legacy = "v" + "1".repeat(21);
  const reserved = "p" + "2".repeat(21);
  for (const id of ["dealer1", legacy]) {
    const visit = crypto.randomUUID();
    await db.prepare("INSERT INTO visits(id,channel,medium,entry_page,entry_listing,created_at) VALUES (?,'direct','unknown','detail',?,?)")
      .bind(visit, id, now).run();
    await db.prepare(`INSERT INTO consultations(idempotency_key,receipt,listing_id,contact,message,created_at,updated_at,pending_visit,pending_step)
      VALUES(?,?,?,'fixture','test',?,?,?,2)`).bind(id, id, id, now, now, visit).run();
  }
  await db.prepare(`INSERT INTO events(source,event_id,schema_version,name,page,listing_id,received_at)
    VALUES('browser','evt',1,'listing_view','detail',?,?)`).bind(reserved, now).run();
  for (const id of ["dealer1", reserved]) assert.equal((await get("listing?id=" + id)).status, 404);
  for (const path of ["consultations","events","events?view=visitors","events?view=log&includeInternal=1&export=1",
    "events?view=acquisition&group=paths", "events?scope=visits", "events?view=log&scope=visits",
    "events?view=acquisition&group=paths&scope=visits"]) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    const body = await response.text();
    assert.ok(body.includes(legacy), path);
    assert.ok(!body.includes("dealer1") && !body.includes(reserved), path);
  }
  for (const id of [legacy, "dealer1"]) {
    await db.prepare(`INSERT INTO events(source,event_id,schema_version,name,page,listing_id,received_at,detail)
      VALUES('agent',?,2,'agent_view','detail',?,?,'ChatGPT-Agent')`).bind(crypto.randomUUID(), id, now).run();
  }
  const requests = await (await get("events?view=agents")).json();
  assert.deepEqual(requests.agents, [{ agent: "ChatGPT-Agent", category: "chatgpt", count: 1, listings: 1 }]);
  const all = await app.dispatchFetch(admin + "/api/admin/events?view=log", { headers: owner });
  assert.ok((await all.text()).includes("dealer1"));
});

test("direct clues are immutable, visible in visit reports and do not exclude suspected bots", async t => {
  const app = productionRuntime();
  t.after(() => app.dispose());
  const db = (await app.getBindings<{ GEO_DB: D1Database }>()).GEO_DB;
  await migrate(db);
  const first = { id: crypto.randomUUID(), visitorId: crypto.randomUUID(), step: 1, channel: "direct", medium: "unknown",
    entryPage: "home", signal: "direct", queryKeys: ["ref", "other"], webdriver: true };
  const send = (visit, ua = "Mozilla/5.0 (Windows NT 10.0) Chrome/151.0") =>
    app.dispatchFetch(host + "/api/events", {
      method: "POST", headers: { Origin: host, "Content-Type": "application/json", "User-Agent": ua },
      body: JSON.stringify({ id: crypto.randomUUID(), version: 2, page: "home", name: "page_view", visit }),
      cf: { country: "KR" },
    });
  assert.equal((await send({ ...first, queryKeys: ["email=private"] })).status, 400);
  assert.equal((await send(first, "Mozilla/5.0 (iPhone) CriOS/130.1 Mobile Safari/604.1 KAKAOTALK/26.1")).status, 202);
  assert.equal((await send({ ...first, step: 2, queryKeys: [], webdriver: undefined })).status, 202);
  const known = { id: crypto.randomUUID(), step: 1, entryPage: "home", channel: "google", medium: "search" };
  assert.equal((await send(known)).status, 202);
  const headers = { "Cf-Access-Jwt-Assertion": await jwt() };
  const read = async (query: string) => {
    const response = await app.dispatchFetch(host + "/api/admin/events?" + query, { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  const paths = await read("view=acquisition&group=paths&kind=direct");
  assert.equal(paths.totals.visits, 1);
  assert.equal(paths.totals.views, 2);
  const visitors = await read("view=visitors&channel=direct&export=1");
  const logs = await read("view=log&visit=" + first.id);
  assert.equal(logs.events.length, 2);
  for (const row of [paths.rows[0], visitors.visitors[0], ...logs.events]) {
    assert.deepEqual([row.directCountry, row.directDevice, row.directBrowser, row.directApp,
      row.directQueryKeys, row.directBotHint], ["KR", "mobile", "Chrome", "kakaotalk", "ref,other", "webdriver"]);
  }
  const attributed = await db.prepare("SELECT * FROM visits WHERE id=?").bind(known.id).first();
  assert.ok(Object.entries(attributed).filter(([key]) => key.startsWith("direct_")).every(([,value]) => value === null));
});

test("traffic dashboard groups providers, counts suspected visits once and separates agent requests", async t => {
  const app = productionRuntime(true);
  t.after(() => app.dispose());
  const { GEO_DB: db, GEO_CRAWLERS } = await app.getBindings();
  await migrate(db);
  const headers = { "Cf-Access-Jwt-Assertion": await jwt() };
  const get = (q: string) => app.dispatchFetch(host + "/api/admin/events?" + q, { headers });
  const read = async (q: string) => {
    const res = await get(q);
    assert.equal(res.status, 200, q);
    return res.json();
  };
  const record = async visit => {
    const res = await app.dispatchFetch(host + "/api/events", {
      method: "POST", headers: { Origin: host, "Content-Type": "application/json" },
      body: JSON.stringify({ id: crypto.randomUUID(), version: 2, name: "page_view", page: "home",
        visit: { id: crypto.randomUUID(), entryPage: "home", step: 1, ...visit } }),
    });
    assert.equal(res.status, 202);
  };
  const google = { visitorId: crypto.randomUUID(), channel: "google" };
  await record({ ...google, medium: "search", signal: "referral", referrerHost: "www.google.co.kr" });
  await record({ ...google, medium: "cpc", signal: "utm", sourceTag: "google-ads" });
  const suspect = { id: crypto.randomUUID(), channel: "direct", medium: "unknown", queryKeys: [], webdriver: true };
  await record(suspect);
  await record({ ...suspect, step: 2 });
  await record({ channel: "chatgpt", medium: "ai", signal: "referral", referrerHost: "chatgpt.com" });
  for (const agent of ["ChatGPT-Agent", "ChatGPT-User", "Claude-User", "GPTBot"]) {
    await db.prepare(`INSERT INTO events(source,event_id,schema_version,name,page,received_at,detail)
      VALUES('agent',?,2,'agent_view','home',?,?)`).bind(crypto.randomUUID(), Date.now(), agent).run();
  }
  await GEO_CRAWLERS.getByName("public-v1").record("GPTBot", "detail", listing);
  const day = 86400000;
  const offset = 9 * 3600000;
  const tomorrow = (Math.floor((Date.now() + offset) / day) + 1) * day - offset;
  for (const days of [1, 3, 5, 7, 30]) {
    const summary = await read("scope=visits&days=" + days);
    assert.equal(summary.until, tomorrow);
    assert.equal(summary.since, tomorrow - days * day);
    const bots = await read("view=agents&days=" + days);
    assert.equal(bots.since, summary.since);
    assert.equal(bots.until, summary.until);
  }
  for (const days of ["2", "4", "6", "03", "3.5"]) {
    assert.equal((await get("days=" + days)).status, 400);
  }
  const visits = await read("scope=visits");
  assert.equal(visits.status.count, 5);
  assert.equal(visits.status.visits, 4);
  assert.deepEqual(visits.totals, [{ name: "page_view", count: 5 }]);
  assert.ok(!("agents" in visits || "topSources" in visits));
  const scope = "view=acquisition&scope=visits";
  const data = await read(scope);
  assert.ok(!("agents" in data));
  assert.equal(data.totals.visitors, 3);
  assert.equal(data.totals.aiVisits, 1);
  assert.equal(data.totals.suspectedVisits, 1);
  assert.equal(data.totals.visitsWithClues, 1);
  assert.equal(data.totals.missingClues, 0);
  assert.equal(data.rows.length, 3);
  assert.deepEqual(data.topSources, data.rows);
  assert.equal(data.rows[0].sourceKey, "google");
  assert.equal(data.rows[0].visits, 2);
  assert.equal(data.rows[0].visitors, 1);
  const paths = await read(scope + "&group=paths&source=google&channel=google");
  assert.deepEqual(paths.topSources, [{ sourceKey: "google", channel: "google", visits: 2 }]);
  assert.deepEqual(paths.rows.map(row => row.sourceTag || row.referrerHost).sort(), ["google-ads", "www.google.co.kr"]);
  const filtered = await read(scope + "&suspected=1&group=type");
  assert.equal(filtered.totals.visits, 1);
  assert.equal(filtered.totals.views, 2);
  assert.deepEqual(filtered.topSources, [{ sourceKey: "direct", channel: "direct", visits: 1 }]);
  const log = (await read("view=log&scope=visits&export=1")).events;
  assert.equal(log.length, 5);
  assert.ok(log.every(row => row.name === "page_view"));
  const { agents, crawlerUnavailable } = await read("view=agents");
  assert.equal(crawlerUnavailable, false);
  assert.deepEqual(agents.map(row => [row.agent, row.category, row.count, row.listings]), [
    ["GPTBot", "automated", 2, 1], ["ChatGPT-Agent", "chatgpt", 1, 0],
    ["ChatGPT-User", "chatgpt", 1, 0], ["Claude-User", "other_ai", 1, 0],
  ]);
  assert.equal((await read("view=log&name=agent_view")).events.length, 5);
  assert.equal((await read("view=log&name=chatgpt_view")).events.length, 2);
  assert.equal((await read("view=log&name=agent:GPTBot")).events.length, 2);
  assert.equal((await read("days=7")).status.count, 10);
  // Before collection began, a missing clue could not rule out an automated browser.
  await db.prepare("UPDATE visits SET direct_device=NULL, direct_browser=NULL, direct_bot_hint=NULL WHERE id=?")
    .bind(suspect.id).run();
  const legacy = await read(scope + "&kind=direct");
  assert.equal(legacy.totals.missingClues, 1);
  assert.equal(legacy.totals.visitsWithClues, 0);
  assert.equal(legacy.totals.suspectedVisits, 0);
  assert.equal((await read(scope + "&suspected=1")).totals.visits, 0);
  for (const q of ["scope=invalid", "view=agents&scope=visits", "view=agents&channel=google",
    "view=log&scope=visits&name=chatgpt_view", scope + "&suspected=2"]) {
    assert.equal((await get(q)).status, 400, q);
  }
});
