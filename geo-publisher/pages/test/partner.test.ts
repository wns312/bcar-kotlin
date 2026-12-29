import assert from "node:assert/strict";
import { test } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { listConsultations, updateConsultation } from "../src/consultations.ts";
import { customerOrigin, serve } from "../src/http.ts";
import { issuePartnerSession } from "../src/partner-access.ts";
import { partner } from "../src/partner.ts";
import { insertInquiry, migrate } from "./migrate.ts";

test("tenant and assignment filters survive delegation, revocation and suspension", async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: "export default {}", cf: false, compatibilityDate: "2026-12-06",
    d1Databases: { GEO_DB: "00000000-0000-4000-8000-000000000077" },
  }));
  t.after(() => mf.dispose());
  const db = (await mf.getBindings()).GEO_DB as D1Database;
  await migrate(db);
  const run = (query: string, ...args: string[]) => db.prepare(query).bind(...args).run();
  await run("INSERT INTO platform_accounts VALUES ('master','issuer','subject','master','active',NULL)");
  const session = (id: string, age = 0) => issuePartnerSession(db, { userId: "user-" + id, verifiedAt: Date.now() - age }, id);
  const cookies = new Map<string, string>();
  for (const shop of ["a", "b"]) {
    await run("INSERT INTO dealerships VALUES (?, 'city', ?, '11000', 'active')", shop, shop);
    for (const suffix of ["owner", "one", "two"]) {
      const member = shop + suffix;
      const user = "user-" + member;
      await run("INSERT INTO partner_users VALUES (?, 'active')", user);
      await run(`INSERT INTO dealership_memberships(id, dealership_id, user_id, role, state)
        VALUES (?, ?, ?, ?, 'pending')`, member, shop, user, suffix === "owner" ? "owner" : "dealer");
      await assert.rejects(session(member), /membership_required/);
      await run(`UPDATE dealership_memberships SET state='active', verified_by='master',
        accepted_by=CASE role WHEN 'dealer' THEN ? ELSE NULL END WHERE id=?`, shop + "owner", member);
      const cookie = await session(member);
      assert.match(cookie, /Path=\/; Secure; HttpOnly; SameSite=Strict/);
      cookies.set(member, cookie.split(";")[0]);
    }
  }
  await assert.rejects(issuePartnerSession(db, { userId: "user-aone", verifiedAt: Date.now() }, "bowner"));
  const addListing = (id: string, shop: string, dealer: string, plate: string) =>
    run("INSERT INTO partner_listings VALUES (?, ?, ?, '11000', ?, 1, 'published')", id, shop, dealer, plate);
  await addListing("car101", "a", "aone", "11가1234");
  await addListing("car102", "a", "atwo", "서울12나2345");
  await addListing("car103", "b", "bone", "123다3456");
  await assert.rejects(addListing("car104", "b", "btwo", "11가1234"), /UNIQUE/);
  await assert.rejects(addListing("car104", "a", "btwo", "11가1235"), /FOREIGN KEY/);
  for (const id of [1, 2, 3, 4]) await insertInquiry(db, id, "car10" + id);
  await run("UPDATE dealership_settings SET require_mapping=1");
  await assert.rejects(insertInquiry(db, 5, "car105"), /listing_unavailable/);
  const env = {
    GEO_DB: db, GEO_PUBLIC_BUCKET: {} as R2Bucket, GEO_PUBLIC_ORIGIN: "https://bcarmotors.com",
    GEO_PUBLIC_LIVE: "true", GEO_CHAKEY_MODE: "live", GEO_PARTNER_ENABLED: "true",
  };
  const call = (who: string, path: string, method = "GET", origin = customerOrigin) => {
    const request = new Request(customerOrigin + "/api/partner/" + path, {
      method, headers: { Cookie: cookies.get(who) ?? "", Origin: origin, "X-Chakey-Request": "partner" },
    });
    return serve(() => partner(request, env));
  };
  const me = new Request(customerOrigin + "/api/partner/me");
  assert.equal((await call("aowner", "inventory")).status, 404);
  const inventory = new Request(customerOrigin + "/api/partner/inventory", {
    method:"POST", headers:{ Cookie:cookies.get("aowner")!, Origin:customerOrigin, "Content-Type":"application/json",
      "X-Chakey-Request":"partner" }, body:JSON.stringify({action:"renew"}),
  });
  assert.equal((await partner(inventory, {...env, GEO_INVENTORY_ENABLED:"true", GEO_PLATFORM_RBAC:"true"})).status,503);
  assert.equal((await partner(me, { ...env, GEO_PARTNER_ENABLED: undefined })).status, 404);
  assert.equal((await call("unknown", "me")).status, 401);
  const visible = async (member: string, ids: string[]) => {
    for (const route of ["listings", "consultations"]) {
      const response = await call(member, route + "?dealershipId=b");
      assert.equal(response.status, 200);
      const records = (await response.json())[route];
      assert.deepEqual(records.map(row => row.listingId).sort(), ids);
    }
  };
  await visible("aowner", ["car101", "car102"]);
  await visible("aone", ["car101"]);
  await visible("bone", ["car103"]);
  const grant = "dealers/aone/manager-grants";
  assert.equal((await call("bowner", grant, "POST")).status, 409);
  assert.equal((await call("aowner", grant, "POST", "https://example.test")).status, 403);
  cookies.set("stale", (await session("aowner", 901000)).split(";")[0]);
  assert.equal((await call("stale", grant, "POST")).status, 401);
  const issued = await call("aowner", grant, "POST");
  assert.equal(issued.status, 201);
  const { id } = await issued.json();
  assert.equal((await call("aowner", grant, "POST")).status, 409);
  assert.equal((await call("aone", "dealers/atwo/manager-grants", "POST")).status, 403);
  await visible("aone", ["car101", "car102"]);
  assert.equal((await call("bowner", grant + "/" + id, "DELETE")).status, 404);
  assert.equal((await call("aowner", grant + "/" + id, "DELETE")).status, 200);
  await visible("aone", ["car101"]);
  assert.equal((await call("aowner", grant, "POST")).status, 201);
  assert.equal((await call("aowner", grant + "/" + id, "DELETE")).status, 404);
  await run("UPDATE partner_users SET state='suspended' WHERE id='user-aowner'");
  assert.equal((await call("aowner", "me")).status, 401);
  await visible("aone", ["car101"]);
  await run("UPDATE dealerships SET state='suspended' WHERE id='a'");
  assert.equal((await call("aone", "me")).status, 401);
  await visible("bone", ["car103"]);
  const legacy = await (await listConsultations(me, db)).json();
  assert.deepEqual(legacy.consultations.map(row => row.listingId), ["car104"]);
  const update = new Request(customerOrigin + "/api/admin/consultations", {
    method: "PATCH", headers: { Origin: customerOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({ status: "complete", version: 1 }),
  });
  assert.equal((await updateConsultation(update, db, "staff:test", "BCAR-0000000000000001")).status, 404);
  assert.equal(await db.prepare("SELECT status FROM consultations WHERE id=1").first("status"), "new");
});
