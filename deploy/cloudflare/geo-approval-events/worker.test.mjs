import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "./worker.mjs";

const env = { APPROVAL_API_ID: "1234567890", APPROVAL_TOKEN: "test" };
const saved = {
  bucket: "bcar-image-storage",
  action: "PutObject",
  object: { key: "geo-public/approvals.json", eTag: "private" },
};

test("one wake-up per batch, only for writes to the exact approval manifest", async t => {
  const send = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  const messages = [
    { body: { ...saved, bucket: "other" } },
    { body: { ...saved, object: { key: "geo-public/approvals.json.tmp" } } },
    { body: { ...saved, action: "DeleteObject" } },
  ];
  await worker.queue({ messages }, env);
  assert.equal(send.mock.callCount(), 0);
  messages.push({ body: saved }, { body: saved });
  await worker.queue({ messages }, env);
  assert.equal(send.mock.callCount(), 1);
  const [url, options] = send.mock.calls[0].arguments;
  assert.equal(url, "https://1234567890.execute-api.ap-northeast-2.amazonaws.com/approvals");
  assert.equal(options.method, "POST");
  assert.equal(options.body, undefined);
  assert.equal(options.headers.Authorization, "Bearer test");
  assert.equal(options.redirect, "manual");
});

test("failed delivery is rejected so Cloudflare Queues will redeliver it", async t => {
  const batch = { messages: [{ body: saved }] };
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  await assert.rejects(worker.queue(batch, env), /503/);
  await assert.rejects(worker.queue(batch, {}), /not configured/);
});
