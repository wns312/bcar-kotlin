import assert from "node:assert/strict";
import { test } from "node:test";
import { shopsFixture } from "./portal-fixture.ts";
import { insertInquiry } from "./migrate.ts";
import { liveReleaseId, previewOwnerReplacements, syncLegacyRelease } from "../src/inventory/legacy.ts";

test("only a reviewed broker duplicate with a matching direct ad and recipient can replace one Suwon ad", async t => {
  const {db,bucket:r2,call,ok,shopA,shopB,submit} = await shopsFixture(t);
  // Adapt Miniflare's cross-process proxy. Checking "body" on that proxy
  // consumes its stream before readRelease() can parse the same object.
  const bucket = { async get(key:string) {
    const object = await r2.get(key);
    return object ? new Response(await object.arrayBuffer()) : null;
  }};
  const admin = "/api/admin/inventory", stock = "/api/partner/inventory";
  const pointer = "geo-public/inventory/current.json";
  const hash = "f".repeat(64);
  const source = JSON.stringify({version:1,routes:{},entrypoints:{"_geo-listings.json":hash}});
  const ownerA = "용인 한길자동차", ownerB = "안산 새봄모터스";
  for (const [dealershipId,externalAgency] of [[shopA,"YI-001"],[shopB,"AS-002"]]) {
    await ok(call("root",admin,{action:"bind",source:"carmodoo",bindingId:crypto.randomUUID(),
      externalAgency,dealershipId,contactRef:"contact-"+externalAgency,evidenceRef:"private-proof",
      expiresMs:Date.now()+3600000}));
  }
  const a = await submit("alice","00가1001"), b = await submit("bob","00나2002");
  const direct = await submit("alice","00다3003");
  const changed = await submit("bob","00라4004");
  const wrongOwner = await submit("alice","00마5005");
  const cars = [
    {carNumber:"00 가 1001",broker:{owner:ownerA.replace(" ",""),presentation:"제시-1001"}},
    {carNumber:"00나2002",broker:{owner:ownerB,presentation:"제시-2002"}},
    {carNumber:"00다3003"},
    {carNumber:"00라4004",broker:{owner:ownerB,presentation:"제시-9999"}},
    {carNumber:"00마5005",broker:{owner:ownerB,presentation:"제시-5005"}},
  ].map((car,i)=>({...car,publicId:"v"+String(i+1).repeat(21)}));
  const ids = cars.map(row=>row.publicId);
  await r2.put(pointer,source);
  await r2.put("geo-public/inventory/objects/"+hash,JSON.stringify(ids));
  const releaseId = await liveReleaseId(bucket);
  const snapshot = {generation:1,releaseId,cars,expiresMs:Date.now()+3600000};
  await syncLegacyRelease(db,bucket,snapshot);
  await insertInquiry(db,1,ids[0]);
  const row = async (actor,r) => (await ok(call(actor,(actor==="root"?admin:stock)+"?view=vehicle&listing="+r.listingId))).row;
  const review = (r,idx,ownerId,letter) => ({
    action:"reviewOwner",requestId:crypto.randomUUID(),ownerId,vehicleKey:letter.repeat(64),
    listingId:r.listingId,version:r.version,brokerId:ids[idx],sourceRelease:releaseId,
    ownershipRef:"private-ownership",rightsRef:"private-rights"
  });
  const first=review(a,0,shopA,"a"), second=review(b,1,shopB,"b");
  const command = (r,action) => ({action, requestId:crypto.randomUUID(), listingId:r.listingId,version:r.version});
  const ad = {listingId:a.listingId,version:a.version,dealershipId:shopA,trade:"direct",vehicleKey:first.vehicleKey};
  const route = {listingId:a.listingId,version:a.version,dealershipId:shopA,contactRef:"contact-YI-001"};
  const preview = (ads=[ad],routes=[route]) => previewOwnerReplacements(db,bucket,releaseId,ads,routes);
  const unchanged = {listingIds:ids,replacements:0};
  assert.deepEqual(await preview(),unchanged);
  for (const [r,i,shop] of [[direct,2,shopA],[changed,3,shopB],[wrongOwner,4,shopA]]) {
    assert.equal((await row("root",r)).brokerId,null);
    assert.equal((await call("root",admin,review(r,i,shop,"d"))).status,409);
  }
  assert.equal((await call("alice",stock,first)).status,403);
  assert.equal((await call("bob",stock,first)).status,403);
  assert.equal((await call("root",admin,{...first,ownerId:shopB})).status,409);
  assert.equal((await call("root",admin,{...first,brokerId:ids[1]})).status,409);
  assert.equal((await call("root",admin,{...first,sourceRelease:"d".repeat(64)})).status,409);
  assert.equal((await call("root",admin,{...first,rightsRef:""})).status,400);
  assert.equal((await ok(call("root",admin,first))).replayed,false);
  assert.equal((await ok(call("root",admin,first))).replayed,true);
  assert.equal((await call("root",admin,{...first,rightsRef:"other"})).status,409);
  assert.equal((await call("root",admin,{...second,vehicleKey:first.vehicleKey})).status,409);
  assert.equal((await row("root",a)).ownerReviewed,1);
  assert.doesNotMatch(JSON.stringify(await row("alice",a)),/private-|brokerId|ownerReviewed|sourceRelease|vehicleKey/);
  assert.equal((await row("root",a)).eligible,0);
  await assert.rejects(insertInquiry(db,2,a.listingId),/listing_unavailable/);
  const {sourceRelease,brokerId,...ordinary} = first;
  assert.equal((await call("root",admin,{...ordinary,action:"approve",requestId:crypto.randomUUID()})).status,409);
  assert.deepEqual(await preview([], [route]),unchanged);
  assert.deepEqual(await preview([ad], []),unchanged);
  for (const mismatch of [{trade:"broker"},{vehicleKey:second.vehicleKey},{version:2},{dealershipId:shopB}]) {
    assert.deepEqual(await preview([{...ad,...mismatch}]),unchanged);
  }
  for (const mismatch of [{contactRef:"contact-AS-002"},{version:2},{dealershipId:shopB}]) {
    assert.deepEqual(await preview([ad],[{...route,...mismatch}]),unchanged);
  }
  await assert.rejects(preview([ad,ad]),/ambiguous_owner/);
  assert.deepEqual(await preview(),{listingIds:[a.listingId,...ids.slice(1)],replacements:1});
  await ok(call("root",admin,second));
  const adB = {...ad,listingId:b.listingId,vehicleKey:second.vehicleKey,dealershipId:shopB};
  const routeB = {...route,listingId:b.listingId,contactRef:"contact-AS-002",dealershipId:shopB};
  const both = () => preview([ad,adB],[route,routeB]);
  assert.deepEqual(await both(),{listingIds:[a.listingId,b.listingId,...ids.slice(2)],replacements:2});
  await ok(call("alice",stock,{...command(a,"price"),priceManwon:1000}));
  assert.equal((await row("root",a)).ownerReviewed,0);
  assert.deepEqual(await both(),{listingIds:[ids[0],b.listingId,...ids.slice(2)],replacements:1});
  await r2.put(pointer,JSON.stringify({version:1,routes:{}}));
  await assert.rejects(both(),/stale_release/);
  assert.equal((await row("root",b)).brokerId,null);
  await r2.put(pointer,source);
  await ok(call("bob",stock,command(b,"sold")));
  assert.deepEqual(await both(),unchanged);
  assert.equal(await db.prepare("SELECT listing_id FROM legacy_consultations WHERE id=1").first("listing_id"),ids[0]);
  assert.equal(await db.prepare("SELECT count(*) n FROM consultation_scope").first("n"),0);
  assert.equal(await db.prepare("SELECT count(*) n FROM inventory_legacy_plates").first("n"),ids.length);
  await assert.rejects(db.prepare("DELETE FROM inventory_owner_reviews").run(),/immutable_event/);
  assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results,[]);
});
