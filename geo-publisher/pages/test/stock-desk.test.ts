import assert from "node:assert/strict";
import { test } from "node:test";
import { shopsFixture } from "./portal-fixture.ts";
import { installLegacySnapshot } from "../src/inventory/publication.ts";
import { liveReleaseId } from "../src/inventory/legacy.ts";

const admin = "/api/admin/inventory";
const stock = "/api/partner/inventory";
const pointer = "geo-public/inventory/current.json";
const cmd = (row, action:string, fields = {}) => ({
  action, requestId:crypto.randomUUID(), listingId:row.listingId, version:row.version, ...fields
});
const approve = (row, ownerId:string, key:string) => cmd(row,"approve",{
  ownerId, vehicleKey:key.repeat(64),ownershipRef:"private-proof",rightsRef:"private-rights",
});

test("two approved shops, separate dealer, live snapshot, decisions, lead routing and irreversible sales", async t => {
  const { db,bucket,call,ok,shopA,shopB,dealer,submit } = await shopsFixture(t);
  const desk = (actor,query="") => ok(call(actor,(actor==="root"?admin:stock)+"?view=desk"+query));
  const post = (actor,body) => ok(call(actor,actor==="root"?admin:stock,body));
  assert.equal((await desk("alice")).linked,false);
  for(const [dealershipId,externalAgency] of [[shopA,"YI-001"],[shopB,"AS-002"]]) {
    await post("root",{action:"bind",source:"carmodoo",bindingId:crypto.randomUUID(),externalAgency,dealershipId,
      contactRef:"private-contact",evidenceRef:"private-evidence",expiresMs:Date.now()+3600000});
  }
  assert.equal((await desk("alice")).linked,true);
  const a = await submit("alice","00가1001"), b = await submit("bob","00나2002",2400);
  assert.equal((await desk("root")).counts.pending,2);
  const scoped = await desk("root","&shop="+shopA);
  assert.equal(scoped.rows.length,1);
  assert.equal(scoped.bindings[0].agency,"YI-001");
  assert.equal(scoped.rows[0].issue,"snapshot");
  assert.equal((await call("root",admin,approve(a,shopA,"a"))).status,409);
  assert.equal((await call("alice",stock+"?view=desk&shop="+shopB)).status,400);
  assert.equal((await call("alice",stock+"?view=desk",undefined,{membership:dealer.id})).status,403);
  assert.equal((await desk("dealer")).counts.all,0);
  assert.equal((await desk("bob","&plate=1001")).rows.length,0);
  assert.equal((await desk("alice")).options.length,1);
  assert.equal((await desk("dealer")).options.length,0);
  assert.equal((await call("bob",stock,cmd(a,"sold"))).status,409);
  assert.equal((await call("alice",stock,cmd(b,"assign",{assignedId:dealer.id}))).status,403);
  assert.equal((await call("bob",stock,cmd(b,"assign",{assignedId:dealer.id}))).status,409);

  const bytes = JSON.stringify({version:1,routes:{}});
  await bucket.put(pointer,bytes);
  await installLegacySnapshot(db,1,await liveReleaseId(bucket),1,["00다3003"],Date.now()+3600000);
  const duplicate = await submit("alice","00다3003");
  assert.equal((await desk("alice","&filter=issues")).rows[0].legacy,"duplicate");
  assert.equal((await call("root",admin,approve(duplicate,shopA,"c"))).status,409);
  const reject = cmd(duplicate,"reject",{reason:"duplicate"});
  assert.equal((await call("alice",stock,reject)).status,403);
  const held = await post("root",reject);
  assert.ok((await post("root",reject)).replayed);
  assert.equal((await desk("alice","&filter=held")).rows[0].reason,"duplicate");
  assert.equal((await call("alice",stock,cmd(held,"renew",{confirmed:true}))).status,409);
  const released = await post("root",cmd(held,"unblock",{reasonRef:"fixed"}));
  assert.equal(released.state,"pending");
  await post("alice",cmd(released,"withdraw"));
  const assign = cmd(a,"assign",{assignedId:dealer.id});
  const assigned = await post("alice",assign);
  assert.ok((await post("alice",assign)).replayed);
  assert.equal((await call("dealer",stock,cmd(assigned,"assign",{assignedId:null}))).status,403);
  assert.equal((await desk("dealer")).rows[0].listingId,a.listingId);
  assert.equal((await call("root",admin,approve(a,shopA,"a"))).status,409);
  assert.equal((await call("root",admin,approve(assigned,shopB,"a"))).status,409);
  await bucket.put(pointer,JSON.stringify({version:1,routes:{},changed:true}));
  assert.equal((await call("root",admin,approve(assigned,shopA,"a"))).status,409);
  await bucket.put(pointer,bytes);
  const approvedA = await post("root",approve(assigned,shopA,"a"));
  const approvedB = await post("root",approve(b,shopB,"b"));
  assert.equal((await desk("root","&filter=eligible")).rows.length,2);
  const lead = row => db.prepare(`INSERT INTO consultations (idempotency_key,receipt,listing_id,contact,message,created_at,updated_at)
    VALUES (?,?,?,'synthetic','fixture',1,1)`).bind(crypto.randomUUID(),crypto.randomUUID(),row.listingId).run();
  await lead(approvedA); await lead(approvedB);
  const leads = async who => (await ok(call(who,"/api/partner/consultations"))).consultations.map(c=>c.listingId);
  assert.deepEqual(await leads("dealer"),[a.listingId]);
  assert.deepEqual(await leads("bob"),[b.listingId]);
  const unassigned = await post("alice",cmd(approvedA,"assign",{assignedId:null}));
  assert.equal(unassigned.state,"pending");
  assert.equal((await desk("dealer")).counts.all,0);
  assert.equal((await call("dealer",stock+"?history="+a.listingId)).status,404);
  assert.deepEqual(await leads("dealer"),[a.listingId]);
  await assert.rejects(lead(approvedA));
  const paused = await post("alice",cmd(unassigned,"pause"));
  assert.equal((await desk("alice","&filter=held")).rows[0].state,"paused");
  await assert.rejects(lead(paused));
  const changed = await post("alice",cmd(paused,"price",{priceManwon:1150}));
  const renewed = await post("alice",cmd(changed,"renew",{confirmed:true}));
  const reapproved = await post("root",approve(renewed,shopA,"a"));
  await lead(reapproved);
  assert.deepEqual(await leads("dealer"),[a.listingId]);
  const stopped = await post("root",cmd(approvedB,"block",{reasonRef:"check"}));
  assert.equal((await desk("bob")).counts.eligible,0);
  const fixed = await post("root",cmd(stopped,"unblock",{reasonRef:"checked"}));
  const again = await post("root",approve(fixed,shopB,"b"));
  const reserved = await post("bob",cmd(again,"reserve"));
  await assert.rejects(lead(reserved));
  await post("bob",cmd(reserved,"sold"));
  await post("alice",cmd(reapproved,"sold"));
  for(const [who,row] of [["alice",reapproved],["bob",reserved]]) {
    const own = await desk(who,"&filter=sold");
    assert.deepEqual(own.rows.map(r=>r.listingId),[row.listingId]);
    assert.equal(own.counts.eligible,0);
    assert.equal((await call(who,stock,cmd(own.rows[0],"renew",{confirmed:true}))).status,409);
    await assert.rejects(lead(row));
    const history = await ok(call(who,stock+"?history="+row.listingId));
    assert.equal(history.rows[0].action,"sold");
    assert.equal(history.rows.at(-1).action,"register");
    assert.doesNotMatch(JSON.stringify({own,history}),/private-|vehicleKey|YI-001|AS-002/);
  }
  const first = await ok(call("alice",stock+"?history="+a.listingId));
  assert.deepEqual(first.rows.map(r=>r.action),["sold","approve","renew","price","pause","assign","approve","assign","register"]);
  assert.equal((await desk("root")).counts.sold,2);
  const late = await submit("bob","00라4010");
  await db.prepare("UPDATE inventory_stock SET until_ms=1 WHERE listing_id=?").bind(late.listingId).run();
  assert.equal((await desk("bob","&filter=expiry")).rows[0].issue,"expired");
  assert.equal((await call("root",admin,approve(late,shopB,"d"))).status,409);
  const returned = await post("bob",cmd(late,"return"));
  assert.equal(returned.state,"returned");
  assert.equal((await call("bob",stock,cmd(returned,"pause"))).status,409);
  assert.equal((await call("root",admin,cmd(returned,"reject",{reason:"price"}))).status,409);
  await assert.rejects(db.prepare("DELETE FROM inventory_decisions").run(),/immutable_event/);
  assert.equal(await db.prepare("SELECT count(*) n FROM legacy_consultations").first("n"),0);
  assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results,[]);
});
