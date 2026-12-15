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
    d1Databases: { GEO_DB: "00000000-0000-4000-8000-000000000001" },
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
  const migration = readFileSync(new URL("../migrations/0001_inbox.sql", import.meta.url), "utf8");
  const statements = migration.trim().split(/;\n\s*(?=CREATE )/);
  await db.batch(statements.map(sql => db.prepare(sql)));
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

test("production routes use only the approved release and restrict admin access", async () => {
  const production = new Miniflare(convertV4MiniflareOptions({
    modules: true, modulesRoot: temporary, scriptPath: join(temporary, "index.js"),
    cf: false, compatibilityDate: "2026-12-06",
    r2Buckets: { GEO_PUBLIC_BUCKET: "test-public-geo" },
    d1Databases: { GEO_DB: "00000000-0000-4000-8000-000000000003" },
    bindings: {
      ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: application, ACCESS_ADMIN_EMAILS: adminEmail,
      GEO_PUBLIC_ORIGIN: host, GEO_PUBLIC_LIVE: "true", GEO_INBOX_ENABLED: "true",
    },
    outboundService: () => Response.json({ keys: [publicJwk] }),
    serviceBindings: { ASSETS: () => new Response("old static deployment") },
  }));
  const prefix = "geo-public/inventory";
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const approved = digest("approved photo");
  const hidden = digest("private photo");
  const path = `/photos/${approved}.jpg`;
  const report = "reports/v" + "a".repeat(21) + "/index.html";
  const viewer = digest("verified ZIP viewer");
  try {
    const bucket = await production.getR2Bucket("GEO_PUBLIC_BUCKET");
    const database = (await production.getBindings<{ GEO_DB: D1Database }>()).GEO_DB;
    const migration = readFileSync(new URL("../migrations/0001_inbox.sql", import.meta.url), "utf8");
    await database.batch(migration.trim().split(/;\n\s*(?=CREATE )/).map(sql => database.prepare(sql)));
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
        "admin/index.html": await upload("consultation inbox"),
        "_geo-listings.json": await upload(JSON.stringify([listing])),
        ...(showPhoto ? { [path.slice(1)]: approved, [report]: viewer } : {}),
      });
      const grouped = Map.groupBy(entries, ([name]) => digest(name).slice(0, 2));
      const routes = Object.fromEntries(await Promise.all([...grouped].map(async ([key, group]) =>
        [key, await upload(JSON.stringify(Object.fromEntries(group)))])));
      await bucket.put(`${prefix}/current.json`, JSON.stringify({ version: 1, routes }));
    };
    await switchRelease(true);
    const index = await production.dispatchFetch(host + "/");
    assert.equal(await index.text(), "BCAR Motors");
    assert.equal(index.headers.get("X-Robots-Tag"), "noindex, nofollow");
    assert.equal((await production.dispatchFetch("https://legacy.example.test/")).status, 404);
    assert.equal(await (await production.dispatchFetch(host + path)).text(), "approved photo");
    const view = await production.dispatchFetch(host + "/" + report);
    assert.equal(await view.text(), "verified ZIP viewer");
    assert.match(view.headers.get("Content-Type")!, /text\/html/);
    assert.equal(view.headers.get("Cache-Control"), "private, no-store");
    for (const file of ["original.html", "view.html", "inspection.zip"]) {
      assert.equal((await production.dispatchFetch(host + "/" + report.replace("index.html", file))).status, 404);
    }
    assert.equal((await production.dispatchFetch(host + `/photos/${hidden}.jpg`)).status, 404);
    assert.equal((await production.dispatchFetch(host + "/_geo-listings.json")).status, 404);
    assert.equal((await production.dispatchFetch(host + "/admin/")).status, 401);
    assert.equal((await production.dispatchFetch(host + "/api/admin/consultations")).status, 401);
    const adminHeaders = { "Cf-Access-Jwt-Assertion": await jwt() };
    assert.equal(await (await production.dispatchFetch(host + "/admin/", { headers: adminHeaders })).text(), "consultation inbox");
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
    assert.equal((await candidates.json() as { candidates: { id: string; approved: boolean }[] }).candidates[0].approved, false);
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
    assert.equal((await revoked.json() as {candidates: {approved: boolean}[]}).candidates[0].approved, false);
    const sent = await production.dispatchFetch(host + "/api/consultations", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Origin": host, "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify(inquiry),
    });
    assert.equal(sent.status, 201);
    const inbox = await production.dispatchFetch(host + "/api/admin/consultations", { headers: adminHeaders });
    assert.equal((await inbox.json() as { consultations: unknown[] }).consultations.length, 1);
    await switchRelease(false);
    assert.equal((await production.dispatchFetch(host + path)).status, 404);
    assert.equal((await production.dispatchFetch(host + "/" + report)).status, 404);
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
    const migration = readFileSync(new URL("../migrations/0001_inbox.sql", import.meta.url), "utf8");
    await testDatabase.batch(migration.trim().split(/;\n\s*(?=CREATE )/).map(sql => testDatabase.prepare(sql)));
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
