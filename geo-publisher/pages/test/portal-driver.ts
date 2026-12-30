// Local-only transport for stock-browser.py. No listening socket or credential output.
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { shopsFixture } from "./portal-fixture.ts";
import { installLegacySnapshot } from "../src/inventory/publication.ts";
import { liveReleaseId } from "../src/inventory/legacy.ts";

const cleanup = [];
const send = data => process.stdout.write("FIXTURE " + JSON.stringify(data) + "\n");
try {
  const { db, bucket, call, shopA, shopB } = await shopsFixture({after:fn=>cleanup.unshift(fn)});
  for (const file of ["index.html","stock.js","portal.js","portal.css"]) {
    await bucket.put("geo-public/onboarding/"+"a".repeat(64)+"/"+file,readFileSync("onboarding/"+file));
  }
  await bucket.put("geo-public/inventory/current.json",JSON.stringify({version:1,routes:{}}));
  await installLegacySnapshot(db,1,await liveReleaseId(bucket),2,["00다3003", {
    carNumber:"00라4004", publicId:"v"+"a".repeat(21), broker:{ owner:"용인 한길자동차", presentation:"제시-4004" }
  }],Date.now()+3600000);
  send({shopA,shopB});
  for await (const line of createInterface({input:process.stdin})) {
    const { name, path, body, membership, origin, host } = JSON.parse(line);
    const response = await call(name,path,body,{host,origin,membership});
    const image = response.headers.get("content-type")==="image/jpeg";
    send({ status:response.status, body:image ? Buffer.from(await response.arrayBuffer()).toString("base64") : await response.text(),
      headers:Object.fromEntries(["content-type","content-security-policy","cache-control"]
        .filter(k => response.headers.has(k)).map(k=>[k,response.headers.get(k)])) });
  }
} finally {
  for (const done of cleanup) await done();
}
