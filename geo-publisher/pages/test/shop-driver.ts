// In-memory Pages transport. No real account, public listener or external requests.
import {createInterface} from "node:readline";
import {marketFixture} from "./market-fixture.ts";
const cleanup=[];
const send=value=>process.stdout.write("FIXTURE "+JSON.stringify(value)+"\n");
try {
  const {publish,customer,clients,close,leads}=await marketFixture({after:fn=>cleanup.unshift(fn)});
  await publish();
  send(clients.map(c=>c.path));
  for await(const line of createInterface({input:process.stdin})){
    const {path,init,sold,check}=JSON.parse(line);
    if (sold!=null) {await close(clients[sold]); await publish(); send(true);continue;}
    if (check) {send([await leads("alice"),await leads("bob"),await leads("dealer")]);continue;}
    const r=await customer(path,init);
    send({status:r.status,headers:Object.fromEntries(["content-type","content-security-policy","cache-control"]
      .filter(k=>r.headers.has(k)).map(k=>[k,r.headers.get(k)])),body:Buffer.from(await r.arrayBuffer()).toString("base64")});
  }
} finally {for (const done of cleanup) await done();}
