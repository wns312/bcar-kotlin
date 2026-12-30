import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { proposal, commit, valid, blocked } from "../app/review-model.js";
import { simulate, examples } from "../app/demo.js";

const item = examples[0];
test("the production manifest has no background site reader, clipboard or cookie permission", () => {
  const manifest = JSON.parse(readFileSync(new URL("../app/manifest.json", import.meta.url)));
  assert.deepEqual(manifest.permissions, ["activeTab","scripting"]);
  assert.deepEqual(manifest.host_permissions, ["https://chakeycatch.com/*"]);
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  assert.match(manifest.content_security_policy.extension_pages, /connect-src 'none'/);
});

test("unverified, missing or invalid entries cannot advance past selection", () => {
  assert.ok(valid(item));
  for (const patch of [{agency:undefined}, {externalId:""}, {presentation:"없음"}, {price:1.5},
    {price:"120,000"}, {price:"0"}, {price:"10000001"}, {agency:"회사명"}]) {
    assert.ok(!valid({...item,...patch}));
  }
  assert.equal(blocked(item,examples,{shopName:"용인예시자동차"}),"");
  assert.equal(blocked(item,examples,{shopName:"다른 곳"}),"다른 상사");
  assert.equal(blocked(item,[item,{...item,externalId:"other"}]),"중복 매물");
  assert.equal(blocked(item,[item,{...item,plate:"00가2000"}]),"중복 매물");
  assert.ok(blocked(examples[3], examples));
});

test("only selected fields leave the extension and a preview never implies a write", () => {
  const draft = proposal({...item,extra:"private"},"membership");
  assert.deepEqual(Object.keys(draft).sort(), ["action","confirmed","externalId","membershipId",
    "ownerAgencyKey","plate","presentation","priceManwon","trade"]);
  const plan = simulate(draft);
  for (const patch of [{action:"sold"},{action:"approve"},{version:4},{listingId:"other"},{bindingId:null}]) {
    assert.equal(commit(draft,{...plan,...patch}), null);
  }
  for (const [i,action] of ["register","renew","price"].entries()) {
    const draft = proposal(examples[i],"membership");
    const preview = simulate(draft);
    const body = commit(draft, preview);
    assert.equal(body.action, action);
    assert.equal(Object.isFrozen(body),true);
    assert.equal(body.previousPrice,undefined);
    assert.ok(body.requestId);
    assert.equal(commit(draft,{ ...preview,action:action==="price"?"renew":"price" }),null);
  }
});

test("only registration sends displayed specifications, never a source URL or photo", () => {
  const vehicle = {modelName:"현대 아반떼",modelYear:2022,mileageKm:0,fuel:"가솔린"};
  for (const row of examples.slice(0,3)) {
    const draft = proposal({...row,vehicle},"member");
    assert.equal(draft.vehicle,undefined);
    const body = commit(draft,simulate(draft),{...vehicle,photo:"private",url:"private"});
    assert.deepEqual(body.vehicle,body.action==="register" ? vehicle : undefined);
  }
});
