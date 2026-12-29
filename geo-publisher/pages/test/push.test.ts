import { migrate, insertInquiry } from "./migrate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import worker from "../push-worker.ts";

test("independent device cursors, overnight summary, retries, stale subscriptions and revocation", async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: "export default {}", cf: false, compatibilityDate: "2026-12-06",
    d1Databases: { GEO_DB: "00000000-0000-4000-8000-000000000099" },
  }));
  t.after(() => mf.dispose());
  const db = (await mf.getBindings()).GEO_DB as D1Database;
  await migrate(db);
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const device = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const raw = async k => Buffer.from(await crypto.subtle.exportKey("raw", k)).toString("base64url");
  const actor = "admin@example.test";
  const env = {
    GEO_DB: db,
    ACCESS_ADMIN_EMAILS: actor,
    GEO_PUSH_PUBLIC_KEY: await raw(key.publicKey),
    GEO_PUSH_PRIVATE_KEY: (await crypto.subtle.exportKey("jwk", key.privateKey)).d!,
  };
  const tick = () => worker.scheduled({} as ScheduledController, env);
  const apple = "https://web.push.apple.com/fixture";
  const chrome = "https://fcm.googleapis.com/fcm/send/fixture";
  for (const endpoint of [apple, chrome]) {
    await db.prepare("INSERT INTO consultation_push_devices(endpoint,actor,p256dh,auth,last_id) VALUES (?,?,?,?,0)")
      .bind(endpoint, actor, await raw(device.publicKey), Buffer.alloc(16, 1).toString("base64url")).run();
  }
  const attempts: string[] = [];
  let retry = true;
  const send = t.mock.method(globalThis, "fetch", async (url, options) => {
    attempts.push(url);
    assert.ok([apple, chrome].includes(url));
    assert.equal(options.redirect, "error");
    assert.equal(options.headers["content-encoding"], "aes128gcm");
    assert.match(options.headers.authorization, /^vapid t=/);
    assert.equal(options.body.byteLength, 4096);
    return new Response(null, { status: url === chrome ? (retry ? 429 : 410) : 201 });
  });
  let now = Date.parse("2026-12-20T22:00:00+09:00");
  t.mock.method(Date, "now", () => now);
  await insertInquiry(db, 1);
  await insertInquiry(db, 2);
  await tick();
  now = Date.parse("2026-12-21T07:59:59+09:00");
  await tick();
  assert.equal(send.mock.callCount(), 0);
  now += 1000;
  await assert.rejects(tick, /Check consultation/);
  await tick();
  assert.deepEqual(attempts.sort(), [apple, chrome].sort());
  assert.equal(await db.prepare("SELECT last_id FROM consultation_push_devices WHERE endpoint=?").bind(apple).first("last_id"), 2);
  retry = false;
  now += 61000;
  await Promise.all([tick(), tick()]);
  assert.equal(attempts.length, 3);
  assert.equal(attempts[2], chrome);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM consultation_push_devices").first("n"), 1);
  // Routed inquiries advance the legacy cursor without notifying the operator.
  await db.prepare("INSERT INTO dealerships VALUES ('shop','city','1','11000','active')").run();
  await db.prepare("INSERT INTO partner_listings VALUES ('dealer1','shop',NULL,'11000','11가1234',1,'published')").run();
  await insertInquiry(db, 3, "dealer1");
  await tick();
  assert.equal(attempts.length, 3);
  assert.equal(await db.prepare("SELECT last_id FROM consultation_push_devices").first("last_id"), 3);
  await insertInquiry(db, 4);
  env.ACCESS_ADMIN_EMAILS = "";
  await tick();
  assert.equal(attempts.length, 3);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM consultation_push_devices").first("n"), 0);
});
