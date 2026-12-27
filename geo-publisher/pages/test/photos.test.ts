import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { fromPublic } from "../src/preview.ts";

const prefix = "geo-public/inventory/";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function inventory(path: string) {
  const part = digest(path).slice(0, 2);
  const files = new Map<string, string>();
  const reads: string[] = [];
  const pointer = prefix + "current.json";
  const bucket = {
    async get(key: string, options?: R2GetOptions) {
      reads.push(key);
      const value = files.get(key);
      if (value == null) return null;
      const etag = digest(value);
      if ((options?.onlyIf as R2Conditional)?.etagDoesNotMatch === etag) return { etag };
      return { body: new Response(value).body, etag, size: value.length, json: async () => JSON.parse(value) };
    },
  } as unknown as R2Bucket;
  function publish(object?: string) {
    const shard = JSON.stringify(object ? { [path]: object } : {});
    const hash = digest(shard);
    files.set(prefix + "objects/" + hash, shard);
    files.set(pointer, JSON.stringify({ version: 1, routes: { [part]: hash } }));
    return prefix + "objects/" + hash;
  }
  async function request(status: number, count: number) {
    reads.length = 0;
    const res = await fromPublic(bucket, "/" + path);
    assert.equal(res?.status, status);
    assert.equal(reads.length, count, JSON.stringify(reads));
    if (count) assert.equal(reads[0], pointer);
    assert.match(res.headers.get("Cache-Control")!, /no-store/);
    return res;
  }
  return { bucket, files, pointer, publish, request };
}

test("public photo access revalidates every hit, miss, removal and republication", async () => {
  const hash = digest("car");
  const path = "photos/" + hash + ".jpg";
  const { bucket, files, pointer, publish, request } = inventory(path);
  const original = "assets/sha256/" + hash.slice(0, 2) + "/" + hash;
  files.set(original, "car");
  publish(hash);
  assert.equal(await (await request(200, 3)).text(), "car");
  assert.equal(await (await request(200, 2)).text(), "car");
  files.delete(original);
  await request(404, 2);
  files.set(original, "car");
  publish();
  await request(404, 2);
  await request(404, 1);
  publish(digest("different photo"));
  await request(404, 2);
  await request(404, 1);
  publish(hash);
  await request(200, 3);
  files.delete(pointer);
  assert.equal(await fromPublic(bucket, "/" + path), undefined);
  files.set(pointer, "{}");
  await assert.rejects(fromPublic(bucket, "/" + path), { status: 503 });
  const shard = publish(digest("new revision"));
  files.delete(shard);
  await assert.rejects(fromPublic(bucket, "/" + path), { status: 503 });
});

test("card thumbnails use their public object, including after replacement", async () => {
  const path = "photos/cards-v1/" + digest("cover") + ".webp";
  const { files, publish, request } = inventory(path);
  for (const contents of ["small", "updated"]) {
    const key = digest(contents);
    files.set(prefix + "objects/" + key, contents);
    publish(key);
    assert.equal(await (await request(200, 3)).text(), contents);
    assert.equal(await (await request(200, 2)).text(), contents);
  }
  publish();
  await request(404, 2);
  await request(404, 1);
});

test("malformed public photo URLs never reach storage", async () => {
  for (const path of ["photos/unknown.jpg", "photos/" + digest("bad") + ".html", "photos/cards-v1/"]) {
    await inventory(path).request(404, 0);
  }
});
