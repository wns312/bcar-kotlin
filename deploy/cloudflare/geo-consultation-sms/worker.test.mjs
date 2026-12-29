import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import worker from "./worker.mjs";

function setup(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T12:00:00+09:00") });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const run = name => db.exec(readFileSync(new URL(name, import.meta.url), "utf8"));
  const migrations = "../../../geo-publisher/pages/migrations/";
  for (const migration of readdirSync(new URL(migrations, import.meta.url)).filter(f => f.endsWith(".sql")).sort()) {
    run(migrations + migration);
  }
  function save(id) {
    db.prepare(`INSERT INTO consultations (idempotency_key, receipt, listing_id, contact, message, created_at, updated_at)
      VALUES (?, ?, 'car101', 'private@example.test', 'not for SMS', 1, 1)
      ON CONFLICT(idempotency_key) DO NOTHING`).run(id, "BCAR-" + id);
  }
  save("historic");
  run("outbox.sql");
  const env = {
    SMS_ENABLED: "true", SMS_FROM: "0200000000", SMS_TO_1: "01000000001", SMS_TO_2: "01000000002",
    SOLAPI_API_KEY: "fixture", SOLAPI_API_SECRET: "local-test-only",
    GEO_DB: { prepare: sql => ({ bind: (...args) => ({ run: () => ({ meta: db.prepare(sql).run(...args) }) }) }) },
  };
  const states = () => db.prepare("SELECT state FROM consultation_sms ORDER BY consultation_id, recipient").all().map(r => r.state);
  return { db, save, env, states, tick: () => worker.scheduled({}, env) };
}
const accepted = () => Response.json({ groupInfo: { count: { registeredSuccess: 1 } }, failedMessageList: [] });

test("Korea 22:00–08:00 defers new inquiries until one morning summary per recipient", async t => {
  const { save, tick, states } = setup(t);
  const setTime = value => t.mock.timers.setTime(Date.parse(value + "+09:00"));
  const send = t.mock.method(globalThis, "fetch", async () => accepted());
  setTime("2026-12-20T21:59:59");
  save("evening");
  await tick();
  assert.equal(send.mock.callCount(), 2);
  for (const time of ["2026-12-20T22:00:00", "2026-12-21T00:00:00", "2026-12-21T07:59:59"]) {
    setTime(time);
    save(time);
    await tick();
  }
  assert.equal(send.mock.callCount(), 2);
  assert.deepEqual(states().slice(2), Array(6).fill("pending"));
  setTime("2026-12-21T08:00:00");
  await tick();
  await tick();
  assert.equal(send.mock.callCount(), 4);
  for (const call of send.mock.calls.slice(2)) {
    assert.match(JSON.parse(call.arguments[1].body).messages[0].text, /새 구매상담 3건/);
  }
  assert.deepEqual(states(), Array(8).fill("accepted"));
});

test("a claim crossing 22:00 stays pending without counting a send attempt", async t => {
  const { save, tick, env, db, states } = setup(t);
  const send = t.mock.method(globalThis, "fetch", async () => accepted());
  save("late");
  t.mock.timers.setTime(Date.parse("2026-12-20T21:59:59+09:00"));
  const prepare = env.GEO_DB.prepare;
  env.GEO_DB.prepare = sql => {
    t.mock.timers.setTime(Date.parse("2026-12-20T22:00:00+09:00"));
    return prepare(sql);
  };
  await tick();
  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(states(), ["pending", "pending"]);
  assert.equal(db.prepare("SELECT SUM(attempts) AS total FROM consultation_sms").get().total, 0);
});

test("only new unique consultations, two staff numbers, one private summary per number", async t => {
  const { save, env, states, tick } = setup(t);
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://api.solapi.com/messages/v4/send-many/detail");
    assert.match(options.headers.Authorization, /^HMAC-SHA256 apiKey=fixture, .*signature=[a-f0-9]{64}$/);
    const { messages } = JSON.parse(options.body);
    assert.equal(messages.length, 1);
    sent.push(messages[0]);
    return accepted();
  });
  await tick();
  assert.deepEqual(states(), []);
  save("first");
  save("first");
  save("second");
  await Promise.all([tick(), tick()]);
  await tick();
  assert.deepEqual(sent.map(m => m.to).sort(), [env.SMS_TO_1, env.SMS_TO_2]);
  for (const m of sent) {
    assert.equal(m.type, "SMS");
    assert.equal(m.text, "[BCAR] 새 구매상담 2건\nhttps://admin.chakeycatch.com/admin/#/inbox");
    assert.ok(Buffer.byteLength(m.text) <= 90);
  }
  assert.deepEqual(states(), Array(4).fill("accepted"));
});

test("retry only the rate-limited recipient and stop after three attempts", async t => {
  const { save, env, db, states, tick } = setup(t);
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_, options) => {
    const [{ to }] = JSON.parse(options.body).messages;
    sent.push(to);
    return to === env.SMS_TO_1 ? accepted() : new Response(null, { status: 429 });
  });
  save("one");
  for (let i = 1; i <= 3; i++) {
    await assert.rejects(tick, /not confirmed/);
    assert.deepEqual(states(), ["accepted", i === 3 ? "failed" : "pending"]);
    await tick();
    db.exec("UPDATE consultation_sms SET attempted_at = 0");
  }
  await tick();
  assert.equal(sent.filter(n => n === env.SMS_TO_1).length, 1);
  assert.equal(sent.filter(n => n === env.SMS_TO_2).length, 3);
});

test("no send with missing settings, no blind repeat after ambiguous acceptance or rejection", async t => {
  const { env, save, tick, states } = setup(t);
  const send = t.mock.method(globalThis, "fetch", async (_, options) => {
    if (JSON.parse(options.body).messages[0].to === env.SMS_TO_1) throw new Error("timeout");
    return Response.json({ failedMessageList: [{}] });
  });
  save("three");
  await worker.scheduled({}, { ...env, SMS_ENABLED: "false" });
  await assert.rejects(worker.scheduled({}, { ...env, SMS_FROM: "" }), /not configured/);
  await assert.rejects(worker.scheduled({}, { ...env, SMS_TO_2: env.SMS_TO_1 }), /not configured/);
  assert.equal(send.mock.callCount(), 0);
  await assert.rejects(tick, /not confirmed/);
  await tick();
  assert.equal(send.mock.callCount(), 2);
  assert.deepEqual(states(), ["unknown", "failed"]);
});

test("routed inquiries never enqueue legacy SMS or send stale queued rows", async t => {
  const { db, save, tick, states } = setup(t);
  const send = t.mock.method(globalThis, "fetch", async () => accepted());
  db.exec("INSERT INTO dealerships VALUES ('shop','city','1','11000','active')");
  db.exec("INSERT INTO partner_listings VALUES ('car101','shop',NULL,'11000','11가1234',1,'published')");
  save("routed");
  assert.deepEqual(states(), []);
  db.exec(`INSERT INTO consultation_sms (consultation_id,recipient)
    SELECT consultation_id,1 FROM consultation_scope`);
  await tick();
  assert.deepEqual(states(), ["pending"]);
  assert.equal(send.mock.callCount(), 0);
});
