import { test } from "node:test";
import assert from "node:assert/strict";
import { marketFixture } from "./market-fixture.ts";
import { syncShopRelease } from "../src/inventory/market.ts";

test("two shops: replace only broker ads, deliver actual HTTP consultations, never resurrect sold stock", async t=>{
  const {db,bucket,customer,clients,close,leads,ids,rows,publish}=await marketFixture(t);
  const [a,b]=clients;
  assert.match(await (await customer("/")).text(),/href="\/shops\/">상사 매물/);
  assert.equal((await customer("/shops/?after=invalid")).status,400);
  const list=async()=> (await customer("/shops/")).text();
  const send=(listingId,version=1,key=crypto.randomUUID())=>customer("/api/consultations",{method:"POST",
    headers:{"Content-Type":"application/json",Origin:"https://chakeycatch.com","Idempotency-Key":key,"X-Shop-Version":String(version)},
    body:JSON.stringify({listingId,contact:"visitor@example.test",message:"구매 가능한가요?"})});
  assert.equal((await send(ids[0])).status,201);
  assert.equal((await customer(a.path)).status,404);
  assert.equal((await send(a.row.listingId,a.version)).status,409);
  assert.deepEqual(await publish(),[ids[2]]);
  const html=await list();
  for(const c of clients) {
    assert.ok(html.includes(c.path));
    const response=await customer(c.path);
    assert.equal(response.status,200);
    assert.doesNotMatch(await response.text(),/private-contact|ownershipRef|vehicleKey|00가1001|00나2002/);
    assert.equal((await customer(c.path+"photo.webp")).status,200);
  }
  assert.equal((await send(ids[0])).status,400);
  assert.equal((await send(ids[2])).status,201);
  assert.equal((await send(a.row.listingId,a.version-1)).status,409);
  const key=crypto.randomUUID();
  assert.equal((await send(a.row.listingId,a.version,key)).status,201);
  assert.equal((await send(a.row.listingId,a.version,key)).status,200);
  assert.equal((await send(b.row.listingId,b.version)).status,201);
  assert.deepEqual(await leads("alice"),[a.row.listingId]);
  assert.deepEqual(await leads("dealer"),[a.row.listingId]);
  assert.deepEqual(await leads("bob"),[b.row.listingId]);
  await close(a);
  assert.equal((await customer(a.path)).status,404);
  assert.equal((await customer(a.path+"photo.webp")).status,404);
  assert.equal((await send(a.row.listingId,a.version)).status,409);
  assert.equal((await send(a.row.listingId,a.version,key)).status,200);
  assert.equal((await customer(b.path)).status,200);
  const collected=[{...rows[0],publicId:"v"+"d".repeat(21)},...rows.slice(1)];
  assert.deepEqual(await publish(collected),[ids[2]]);
  assert.ok(!(await list()).includes(a.path));
  await close(b);
  assert.deepEqual(await publish(),[ids[2]]);
  assert.match(await list(),/현재 판매 중인 상사 매물이 없습니다/);
  assert.equal((await send(b.row.listingId,b.version)).status,409);
  assert.deepEqual(await leads("bob"),[b.row.listingId]);
  assert.equal(await db.prepare("SELECT count(*) n FROM legacy_consultations").first("n"),2);
  assert.equal(await db.prepare("SELECT count(*) n FROM shop_transfers").first("n"),2);
  assert.deepEqual(await publish([{...rows[0],presentationNumber:"제시-8888"},
    {...rows[1],seller:{trade:"직접매도"}},rows[2]]),ids);
  await syncShopRelease(db,bucket);
  assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results,[]);
});
