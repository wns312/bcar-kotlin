import worker from "../market-worker.ts";
import { shopsFixture } from "./portal-fixture.ts";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { prepareShopTransfers, stageShopCard } from "../src/inventory/market.ts";

const hash = data => createHash("sha256").update(data).digest("hex");
const prefix = "geo-private/owner-market/", pointer="geo-public/inventory/current.json";
const publicFiles = "geo-public/inventory/objects/";
const py = `
import json,sys,time
from partner_legacy_inventory import OwnerRelease, _encode
data = json.load(sys.stdin)
objects = data['objects']
plan = OwnerRelease(data['previous'],lambda k: objects.get(k,'').encode() or None,
                    int(time.time()*1000),allow_transfers=data['allowTransfers'])
catalog = {'listings':data['cars'],'reusedInspectionViews':[]}
plan.filter(catalog)
ids = [row['publicId'] for row in catalog['listings']]
current = {'version':1,'routes':{},'listingCount':len(ids),'entrypoints':data['entries']}
plan.validate(int(time.time()*1000))
plan.attach(current,ids,catalog,lambda k,v:objects.update({k:v.decode()}))
print(json.dumps([ids,objects,_encode(current).decode()]))
`;
export async function marketFixture(t,pagesOpen=true) {
  const fixture=await shopsFixture(t,pagesOpen);
  const {app,db,bucket:r2,call,ok,shopA,shopB,submit,dealer}=fixture;
  const bucket={async get(key:string) {
    const obj=await r2.get(key);
    if (!obj) return null;
    const bytes=await obj.arrayBuffer();
    return Object.assign(new Response(bytes),{size:bytes.byteLength});
  },put:(...args)=>r2.put(...args)};
  const customer=(path,init={})=>app.dispatchFetch("https://chakeycatch.com"+path,init);
  const admin="/api/admin/inventory", stock="/api/partner/inventory";
  const rows = ["용인 한길자동차","안산 새봄모터스",null].map((name,i)=>({
    publicId:"v"+String(i+1).repeat(21),registrationNumber:["00가1001","00나2002","00다3003"][i],
    presentationNumber:"제시-"+String((i+1)*1001),
    seller:name?{trade:"매매알선",ownerDealer:name}:{trade:"직접매도"},
  }));
  let previous={},release="",generation=0;
  const syncEnv={GEO_DB:db,GEO_PUBLIC_BUCKET:bucket,GEO_SHOP_SYNC_ENABLED:"true"};
  async function publish(cars=rows,allowTransfers=true) {
    const objects={};
    for (const key of [previous.ownerInventory,"requests/"+release]) {
      if (!key) continue;
      const file=await r2.get(prefix+key);
      if (file) objects[prefix+key]=await file.text();
    }
    const manifest=hash("manifest"+ ++generation);
    const entries={"_geo-listings.json":manifest,"index.html":hash("home")};
    await r2.put(publicFiles+entries["index.html"],'<html><head></head><header class="site-header"><nav><a class="nav-inventory" href="/cars/">매물 찾기</a></nav></header></html>',
      {httpMetadata:{contentType:"text/html"}});
    const [ids,files,current]=JSON.parse(execFileSync("python3",["-c",py],{
      input:JSON.stringify({cars,previous,objects,entries,allowTransfers}),env:{...process.env,PYTHONPATH:"../../tools"},encoding:"utf8"}));
    previous=JSON.parse(current);
    await r2.put(prefix+previous.ownerInventory,files[prefix+previous.ownerInventory]);
    await r2.put(publicFiles+manifest,JSON.stringify(ids));
    await r2.put(pointer,current);
    await worker.scheduled({},syncEnv);
    release=await db.prepare("SELECT release_id FROM inventory_legacy_head").first("release_id");
    assert.equal(release,hash(current));
    assert.equal(await r2.get(prefix+"requests/"+release),null);
    return ids;
  }
  const ids=await publish();
  const originalRelease=release;
  const change=(row,action,extra={})=>({action,requestId:crypto.randomUUID(),listingId:row.listingId,version:row.version,...extra});
  const clients = [];
  for (const [i,shop] of [shopA,shopB].entries()) {
    const actor=i?"bob":"alice",code=i?"AS-002":"YI-001",contactRef="private-contact-"+i;
    await ok(call("root",admin,{action:"bind",source:"carmodoo",bindingId:crypto.randomUUID(),
      externalAgency:code,dealershipId:shop,contactRef,evidenceRef:"proof",expiresMs:Date.now()+3600000}));
    let row=await submit(actor,rows[i].registrationNumber,i?2450:1690);
    if (!i) row=await ok(call(actor,stock,change(row,"assign",{assignedId:dealer.id})));
    row=await ok(call(actor,stock,change(row,"vehicle",{vehicle:{
      modelName:i?"기아 쏘렌토 2.2 노블레스":"현대 아반떼 1.6 인스퍼레이션",modelYear:i?2022:2021,
      mileageKm:i?49800:35200,fuel:i?"디젤":"가솔린"}})));
    const vehicleKey=(i?"a":"b").repeat(64);
    await ok(call("root",admin,change(row,"reviewOwner",{brokerId:ids[i],sourceRelease:release,
      vehicleKey,ownerId:shop,ownershipRef:"proof"+i,rightsRef:"rights"+i})));
    const photo=readFileSync(process.env.SHOP_SAMPLE_DIR?process.env.SHOP_SAMPLE_DIR+"/"+i+".webp":
      "../src/main/resources/sample/vehicles.webp");
    await r2.put(prefix+"photos/"+hash(photo),photo);
    const card={listingId:row.listingId,version:row.version,dealershipId:shop,vehicleKey,contactRef,
      disclosure:"가상 상사 · 테스트 차량으로 실제 구매할 수 없습니다.",photoHash:hash(photo),untilMs:Date.now()+3600000};
    if (!i) {
      await assert.rejects(stageShopCard(db,bucket,release,{...card,contactRef:"other"}));
      await assert.rejects(stageShopCard(db,bucket,release,{...card,photoHash:"0".repeat(64)}));
      assert.equal(await prepareShopTransfers(db,bucket),0);
    }
    clients.push({actor,card,row,path:"/shops/"+row.listingId+"/",version:row.version+1});
  }
  await r2.put(prefix+"approved/"+release,JSON.stringify(clients.map(c=>c.card)));
  // Approved inputs alone must not stage ads or request a broker withdrawal.
  await r2.delete(prefix+"requests/"+release);
  await worker.scheduled({},syncEnv);
  assert.equal(await r2.get(prefix+"requests/"+release),null);
  assert.equal(await db.prepare("SELECT count(*) n FROM shop_cards").first("n"),0);
  const run=()=>worker.scheduled({},{...syncEnv,GEO_SHOP_MARKET_ENABLED:"true"});
  await run();
  await run(); // retries must be safe
  assert.equal(await prepareShopTransfers(db,bucket),2);
  const close=async c=>ok(call(c.actor,stock,change({...c.row,version:c.version},"sold")));
  const leads=async who=>(await ok(call(who,"/api/partner/consultations"))).consultations.map(c=>c.listingId);
  return {...fixture,bucket,customer,clients,close,leads,ids,rows,publish,originalRelease};
}
