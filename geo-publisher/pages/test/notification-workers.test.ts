import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

// Exercise the bundled Workers together. Node's fetch supports redirect "error" by
// default, while the Workers runtime requires an explicit compatibility flag.
test("one inbox can alert two opted-in browsers and both SMS recipients independently", async t => {
  const temp = mkdtempSync(join(tmpdir(), "bcar-alerts-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const sms = "../../deploy/cloudflare/geo-consultation-sms/";
  const morning = Date.parse("2026-12-21T08:00:03+09:00");
  const clock = `globalThis.Date = class extends Date {
    constructor(...args) { super(...(args.length ? args : [${morning}])); }
    static now() { return ${morning}; }
  };\n`;
  const recipients = ["01000000001", "01000000002"];
  const sent: string[] = [];
  const runtime = (file: string, source: string, bindings: Record<string, string>) => {
    const config = JSON.parse(readFileSync(file, "utf8").replace(/^\s*\/\/.*$/gm, ""));
    assert.deepEqual(config.triggers.crons, ["*/5 0-12,23 * * *"]);
    return {
      name: config.name, modules: true, script: clock + source, bindings,
      compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
      d1Databases: { GEO_DB: "00000000-0000-4000-8000-000000000066" },
      async outboundService(request: Request) {
        const host = new URL(request.url).hostname;
        if (host === "api.solapi.com") {
          const { messages } = await request.json();
          assert.equal(messages.length, 1);
          assert.match(messages[0].text, /구매상담 2건/);
          sent.push(messages[0].to);
          return Response.json({ groupInfo: { count: { registeredSuccess: 1 } }, failedMessageList: [] });
        }
        assert.equal(request.headers.get("content-encoding"), "aes128gcm");
        assert.equal(request.headers.get("ttl"), "3600");
        assert.match(request.headers.get("authorization") ?? "", /^vapid t=/);
        assert.equal((await request.arrayBuffer()).byteLength, 4096);
        sent.push(host);
        return new Response(null, { status: 201 });
      },
    };
  };
  execFileSync("node", ["node_modules/wrangler/bin/wrangler.js", "deploy", "--dry-run",
    "--config", "wrangler.push.jsonc", "--outdir", temp], {
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const raw = async k => Buffer.from(await crypto.subtle.exportKey("raw", k)).toString("base64url");
  const actor = "admin@example.test";
  const pushWorker = runtime("wrangler.push.jsonc", readFileSync(join(temp, "push-worker.js"), "utf8"), {
    ACCESS_ADMIN_EMAILS: actor, GEO_PUSH_PUBLIC_KEY: await raw(key.publicKey),
    GEO_PUSH_PRIVATE_KEY: (await crypto.subtle.exportKey("jwk", key.privateKey)).d!,
  });
  const smsWorker = runtime(sms + "wrangler.jsonc", readFileSync(sms + "worker.mjs", "utf8"), {
    SMS_ENABLED: "true", SMS_TO_1: recipients[0], SMS_TO_2: recipients[1], SMS_FROM: "00000000",
    SOLAPI_API_KEY: "test", SOLAPI_API_SECRET: "test",
  });
  const mf = new Miniflare(convertV4MiniflareOptions({ cf: false, workers: [pushWorker, smsWorker] }));
  t.after(() => mf.dispose());
  const db = (await mf.getBindings(pushWorker.name)).GEO_DB as D1Database;
  await db.prepare("CREATE TABLE consultations (id INTEGER PRIMARY KEY)").run();
  await db.prepare(readFileSync("migrations/0005_push.sql", "utf8")).run();
  const staff = "staff:" + crypto.randomUUID();
  await db.prepare("CREATE TABLE staff_accounts (id TEXT PRIMARY KEY)").run();
  await db.prepare("INSERT INTO staff_accounts VALUES (?)").bind(staff).run();
  const outbox = readFileSync(sms + "outbox.sql", "utf8").split(/;\s*\n(?=CREATE )/);
  await db.batch(outbox.map(q => db.prepare(q)));
  for (const endpoint of ["https://web.push.apple.com/local", "https://fcm.googleapis.com/fcm/send/local"]) {
    const device = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    await db.prepare("INSERT INTO consultation_push_devices(endpoint,actor,p256dh,auth,last_id) VALUES(?,?,?,?,0)")
      .bind(endpoint, endpoint.includes("apple.com") ? staff : actor, await raw(device.publicKey), Buffer.alloc(16, 1).toString("base64url")).run();
  }
  await db.prepare("INSERT INTO consultations VALUES(1),(2)").run();
  const workers = await Promise.all([mf.getWorker(pushWorker.name), mf.getWorker(smsWorker.name)]);
  for (const time of [morning, morning + 5 * 60000]) {
    const results = await Promise.all(workers.map(w => w.scheduled({ scheduledTime: new Date(time) })));
    assert.deepEqual(results.map(r => r.outcome), ["ok", "ok"]);
  }
  assert.deepEqual(sent.sort(), [...recipients, "fcm.googleapis.com", "web.push.apple.com"]);
});
