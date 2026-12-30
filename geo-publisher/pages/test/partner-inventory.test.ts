import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { migrate } from "./migrate.ts";
import { partner } from "../src/partner.ts";
import { issuePartnerSession } from "../src/partner-access.ts";
import { customerOrigin, serve } from "../src/http.ts";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { inventoryCommand, listInventory, manageBinding } from "../src/inventory/commands.ts";
import { handleInventory } from "../src/inventory/api.ts";
import { installLegacySnapshot, eligibleListing } from "../src/inventory/publication.ts";

let mf: Miniflare;
let db: D1Database;
let bindings: D1Database[];
const q = (sql, ...args) => db.prepare(sql).bind(...args);
const master = {
  kind: "reviewer",
  platformId: "master",
  identity: {
    issuer: "fixture",
    subject: "master",
    listed: true,
    email: "master@example.test",
    issuedAt: Date.now(),
  },
};
const member = (digest: string) => ({ kind: "partner", digest });
const boss = member("Aowner");
const other = member("Bowner");
const dealer = member("Adealer");
const tomorrow = () => Date.now() + 86400000;
const release = "a".repeat(64);
const binding = (id: string) => ({
  action: "bind",
  bindingId: id,
  source: "carmodoo",
  externalAgency: "source" + id,
  dealershipId: id,
  contactRef: "contact" + id,
  evidenceRef: "file" + id,
  expiresMs: tomorrow(),
});
const cmd = (actor, input, ttl = 86400000) => inventoryCommand(db, actor, input, ttl);
const registration = (n: number, agency = "A") => ({
  action: "register",
  requestId: crypto.randomUUID(),
  bindingId: agency,
  ownerAgencyKey: "source" + agency,
  externalId: "item" + n,
  presentation: "P-" + n,
  plate: "00 가 " + n,
  assignedId: agency + "dealer",
  regionCode: "41461",
  trade: "direct",
  priceManwon: 1250,
  confirmed: true,
});
const change = (row, action, extra = {}) => ({
  action,
  requestId: crypto.randomUUID(),
  listingId: row.listingId,
  version: row.version,
  ...extra,
});
const approve = (row, n: number, ownerId = "A") =>
  cmd(
    master,
    change(row, "approve", {
      vehicleKey: n.toString().padStart(64, "0"),
      ownerId,
      ownershipRef: "proof" + n,
      rightsRef: "rights" + n,
    }),
  );
const visible = (row) => eligibleListing(db, row.listingId, release);
const inquire = (listingId: string) =>
  q(
    `INSERT INTO consultations (idempotency_key,receipt,listing_id,contact,message,created_at,updated_at)
  VALUES (?,?,?,'synthetic','fixture',1,1)`,
    crypto.randomUUID(),
    crypto.randomUUID(),
    listingId,
  ).run();

before(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      cf: false,
      compatibilityDate: "2026-12-06",
      script: "export default {fetch(){return new Response('test')}}",
      d1Databases: Object.fromEntries(Array.from({ length: 12 }, (_, i) => ["DB" + i, "stock-" + i])),
    }),
  );
  bindings = Object.values(await mf.getBindings());
});
beforeEach(async () => {
  db = bindings.pop()!;
  await migrate(db);
  const seed = [];
  seed.push(q("INSERT INTO platform_accounts VALUES ('master','fixture','master','master','active',NULL)"));
  assert.equal(await q("SELECT require_mapping FROM dealership_settings WHERE id=1").first("require_mapping"), 0);
  for (const id of ["A", "B", "S"]) {
    seed.push(q("INSERT INTO dealerships VALUES (?,'test',?,?,'active')", id, id, id === "S" ? "41111" : "41461"));
    for (const role of ["owner", "dealer", "second"]) {
      const who = id + role;
      seed.push(q("INSERT INTO partner_users VALUES (?,'active')", who));
      seed.push(
        q(
          "INSERT INTO dealership_memberships(id,dealership_id,user_id,role,state) VALUES (?,?,?,?,'pending')",
          who,
          id,
          who,
          role === "owner" ? role : "dealer",
        ),
      );
      seed.push(
        q(
          "UPDATE dealership_memberships SET state='active',verified_by='master',accepted_by=? WHERE id=?",
          role === "owner" ? null : id + "owner",
          who,
        ),
      );
      seed.push(q("INSERT INTO partner_sessions VALUES (?,?,?,?)", who, who, Date.now(), Date.now() + 3600000));
    }
  }
  await db.batch(seed);
  for (const id of ["A", "B"]) await manageBinding(db, master, binding(id));
});
after(async () => await mf?.dispose());
const initLegacy = () => installLegacySnapshot(db, 1, release, 1, ["99나9999"], tomorrow());

test("only authorized verified direct stock outside Suwon can enter", async () => {
  await assert.rejects(manageBinding(db, master, binding("S")));
  await assert.rejects(manageBinding(db, boss, binding("C")));
  for (const bad of [
    { trade: "brokerage" },
    { trade: "unknown" },
    { confirmed: false },
    { priceManwon: -1 },
    { ownerAgencyKey: "sourceB" },
    { regionCode: "41111" },
    { bindingId: "B" },
    { assignedId: "Bdealer" },
    { dealershipId: "B" },
  ]) {
    await assert.rejects(cmd(boss, { ...registration(1000), ...bad }));
  }
  await assert.rejects(cmd(member("expired"), registration(1001)));
  await assert.rejects(cmd(member("Asecond"), registration(1001)));
  assert.equal(await q("SELECT count(*) n FROM inventory_events").first("n"), 0);
});

test("idempotent registration, approval and scoped inbox; legacy unaffected", async () => {
  const req = registration(1002);
  const pending = await cmd(dealer, req);
  assert.equal((await cmd(dealer, req)).listingId, pending.listingId);
  assert.equal((await cmd(dealer, req)).replayed, true);
  await assert.rejects(cmd(dealer, { ...req, priceManwon: 12 }));
  assert.equal((await listInventory(db, other)).rows.length, 0);
  assert.equal((await listInventory(db, member("Asecond"))).rows.length, 0);
  await assert.rejects(cmd(other, change(pending, "sold")));
  assert.equal(await visible(pending), null);
  await assert.rejects(approve(pending, 1002));
  await installLegacySnapshot(db, 1, release, 1, ["99나9999"], tomorrow());
  await assert.rejects(approve(pending, 1002, "B"));
  const pub = await approve(pending, 1002);
  assert.equal((await visible(pub)).contactRef, "contactA");
  assert.equal(await eligibleListing(db, pub.listingId, "wrong"), null);
  await inquire(pub.listingId);
  const scope = await q("SELECT * FROM consultation_scope WHERE listing_id=?", pub.listingId).first();
  assert.equal(scope.dealership_id, "A");
  assert.equal(scope.assigned_id, "Adealer");
  assert.equal(await q("SELECT count(*) n FROM consultation_access WHERE dealership_id='B'").first("n"), 0);
  await assert.rejects(inquire("p" + "f".repeat(21)));
  await inquire("v" + "f".repeat(21));
  assert.equal(await q("SELECT count(*) FROM legacy_consultations").first("count(*)"), 1);
});

test("one submitted plate under concurrent requests; a vehicle cannot use two plates", async () => {
  await initLegacy();
  await approve(await cmd(boss, registration(1002)), 1002);
  const both = await Promise.allSettled([cmd(boss, registration(1010)), cmd(other, registration(1010, "B"))]);
  assert.equal(both.filter((x) => x.status === "fulfilled").length, 1);
  const shared = await Promise.allSettled([
    cmd(dealer, registration(1014)),
    cmd(member("Asecond"), { ...registration(1015), externalId: "item1014", assignedId: "Asecond" }),
  ]);
  assert.equal(shared.filter(x => x.status === "fulfilled").length, 1);
  const second = await cmd(other, registration(1011, "B"));
  await assert.rejects(approve(second, 1002, "B")); // same verified identity as A
  assert.equal(await visible(second), null);
  const legacy = await cmd(boss, { ...registration(1012), plate: "99 나 9999" });
  await assert.rejects(approve(legacy, 1012));
  assert.equal(await visible(legacy), null);
});

test("price and renewal require re-review, stop wins stale version, no resurrection", async () => {
  await initLegacy();
  const pub = await approve(await cmd(boss, registration(1020)), 1020);
  const price = change(pub, "price", { priceManwon: 1190 });
  const pending = await cmd(dealer, price);
  assert.equal(await visible(pub), null);
  await assert.rejects(inquire(pub.listingId));
  await assert.rejects(cmd(boss, change(pub, "price", { priceManwon: 1 })));
  const updated = await approve(pending, 1020);
  assert.equal((await visible(pub)).priceManwon, 1190);
  const reserved = await cmd(boss, change(updated, "reserve"));
  assert.equal(await visible(pub), null);
  await assert.rejects(approve(reserved, 1020));
  const renewed = await cmd(boss, change(reserved, "renew", { confirmed: true }));
  const restored = await approve(renewed, 1020);
  assert.ok(await visible(pub));
  const sold = await cmd(boss, change(pub, "sold"));
  assert.equal(sold.state, "sold");
  const history = (who) =>
    handleInventory(new Request("https://fixture.test/api/inventory?history=" + sold.listingId), db, who, 1000);
  const timeline = await (await history(boss)).json();
  assert.equal(timeline.rows[0].action, "sold");
  assert.deepEqual(
    timeline.rows.filter((r) => r.priceManwon).map((r) => r.priceManwon),
    [1190, 1250],
  );
  assert.doesNotMatch(JSON.stringify(timeline), /rights|proof|master|vehicleKey|contactRef/);
  assert.equal((await history(other)).status, 404);
  assert.equal((await history(member("Asecond"))).status, 404);
  assert.equal((await history(dealer)).status, 200);
  await assert.rejects(inquire(pub.listingId));
  assert.equal((await cmd(dealer, price)).state, "sold");
  await assert.rejects(cmd(boss, change(restored, "renew", { confirmed: true })));
  await assert.rejects(cmd(boss, registration(1020)));
  await assert.rejects(approve(sold, 1020));
  await assert.rejects(cmd(boss, { ...registration(1020), externalId: "recycled" }));
  const changedPlate = await cmd(boss, { ...registration(1021), presentation: "P-1020" });
  await assert.rejects(approve(changedPlate, 1020));
  const resale = await cmd(boss, { ...registration(1020), presentation: "P-new-1020" });
  assert.notEqual(resale.listingId, sold.listingId);
  assert.equal(await visible(resale), null);
  assert.equal(await visible(sold), null);
});

test("timeline expiration, forced hold, no manager bypass or renewal from unconfirmed source", async () => {
  await initLegacy();
  const pending = await cmd(boss, registration(1030));
  const pub = await approve(pending, 1030);
  const held = await cmd(master, change(pub, "block", { reasonRef: "case-123" }));
  await assert.rejects(cmd(boss, change(held, "renew", { confirmed: true })));
  await assert.rejects(cmd(boss, change(held, "reserve")));
  await assert.rejects(cmd(boss, change(held, "price", { priceManwon: 100 })));
  assert.equal(await visible(held), null);
  await assert.rejects(approve(held, 1030));
  await assert.rejects(cmd(boss, change(held, "unblock", { reasonRef: "case-124" })));
  const released = await cmd(master, change(held, "unblock", { reasonRef: "case-124" }));
  assert.equal(await visible(held), null);
  const approved = await approve(released, 1030);
  const expiring = await cmd(boss, change(approved, "renew", { confirmed: true }), 1);
  await new Promise((resolve) => setTimeout(resolve, 10));
  await assert.rejects(approve(expiring, 1030));
  await assert.rejects(cmd(boss, change(expiring, "renew", { confirmed: false })));
  await assert.rejects(inquire(pub.listingId));
  const back = await cmd(boss, change(expiring, "return"));
  assert.equal(back.state, "returned");
  await assert.rejects(cmd(boss, change(back, "renew", { confirmed: true })));
});

test("manual partial import never sweeps existing rows, input rejects caller supplied scope", async () => {
  await initLegacy();
  await approve(await cmd(boss, registration(1002)), 1002);
  const post = (body, session = boss) =>
    handleInventory(
      new Request("https://fixture.test/api/inventory", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://fixture.test" },
        body: JSON.stringify(body),
      }),
      db,
      session,
      3600000,
    );
  const payload = { action: "import", rows: [registration(1040), registration(1041, "B"), { action: "sold" }] };
  const result = await (await post(payload)).json();
  assert.equal(result.results[0].state, "pending");
  assert.ok(result.results[1].error);
  assert.ok(result.results[2].error);
  assert.ok((await (await post(payload)).json()).results[0].replayed);
  assert.equal((await post({ action: "import", rows: [] })).status, 400);
  assert.equal((await post({ ...registration(1042), actor: "master" })).status, 400);
  assert.equal((await post(registration(1043), null)).status, 401);
  assert.equal(await q("SELECT count(*) n FROM inventory_public WHERE price_manwon=1250").first("n"), 1);
});

test("partial or old Suwon releases cannot replace a complete release; new conflict removes eligibility", async () => {
  await initLegacy();
  const pub = await approve(await cmd(boss, registration(1050)), 1050);
  const next = "b".repeat(64);
  await assert.rejects(installLegacySnapshot(db, 2, next, 2, ["01다1111"], tomorrow()));
  assert.ok(await visible(pub));
  await installLegacySnapshot(db, 2, next, 2, ["01다1111", "00가1050"], tomorrow());
  await assert.rejects(installLegacySnapshot(db, 1, release, 1, ["99나9999"], tomorrow()));
  assert.equal(await eligibleListing(db, pub.listingId, next), null);
  await assert.rejects(inquire(pub.listingId));
  const expired = await q("SELECT generation FROM inventory_legacy_head").first("generation");
  assert.equal(expired, 2);
  assert.equal(await q("SELECT count(*) n FROM inventory_legacy_plates").first("n"), 2);
  await assert.rejects(q("INSERT INTO inventory_legacy_plates(release_id,plate_key) VALUES (?,?)", next, "99나6666").run());
  // Force a failure after the old head has been removed in the same D1 transaction.
  await assert.rejects(
    db.batch([
      q("DELETE FROM inventory_legacy_head"),
      q("DELETE FROM inventory_legacy_plates"),
      q("INSERT INTO inventory_legacy_head VALUES (1,3,?,?,1)", release, tomorrow()),
    ]),
  );
  assert.equal(await q("SELECT generation FROM inventory_legacy_head").first("generation"), 2);
  assert.equal(await q("SELECT count(*) n FROM inventory_legacy_plates").first("n"), 2);
});

test("disabled membership and revoked binding block disclosure and further inquiries", async () => {
  await installLegacySnapshot(db, 2, "b".repeat(64), 1, ["99나9999"], tomorrow());
  const pub = await approve(await cmd(other, registration(1060, "B")), 1060, "B");
  assert.ok(await eligibleListing(db, pub.listingId, "b".repeat(64)));
  await q("UPDATE dealership_memberships SET state='suspended' WHERE id='Bdealer'").run();
  assert.equal(await eligibleListing(db, pub.listingId, "b".repeat(64)), null);
  await assert.rejects(listInventory(db, member("Bdealer")));
  await assert.rejects(cmd(member("Bdealer"), change(pub, "price", { priceManwon: 1 })));
  await assert.rejects(inquire(pub.listingId));
  const unassigned = await approve(await cmd(other, { ...registration(1061, "B"), assignedId: null }), 1061, "B");
  await manageBinding(db, master, { action: "revoke", bindingId: "B" });
  assert.equal(await eligibleListing(db, unassigned.listingId, "b".repeat(64)), null);
  await assert.rejects(inquire(unassigned.listingId));
  assert.equal((await cmd(other, change(unassigned, "withdraw"))).state, "withdrawn");
});

test("manual events are immutable and permission is checked again on replay", async () => {
  const req = registration(1070);
  const row = await cmd(boss, req);
  await assert.rejects(q("DELETE FROM inventory_events WHERE seq=?", row.eventId).run());
  await assert.rejects(q("UPDATE inventory_events SET action='sold' WHERE seq=?", row.eventId).run());
  await q("DELETE FROM partner_sessions WHERE digest='Aowner'").run();
  await assert.rejects(cmd(boss, req));
  assert.equal((await handleInventory(new Request("https://fixture.test/api/inventory"), db, boss, 1000)).status, 403);
  assert.equal((await listInventory(db, master)).rows[0].state, "pending");
});

test("production-shaped R2 release and D1 must match exactly; a pointer change fails closed", async () => {
  const { syncLegacyRelease, checkLiveListing } = await import("../src/inventory/legacy.ts");
  const hash = "d".repeat(64),
    id = "v" + "a".repeat(21);
  let pointer = JSON.stringify({ version: 1, routes: {}, entrypoints: { "_geo-listings.json": hash } });
  const bucket = {
    async get(key: string) {
      if (key === "geo-public/inventory/current.json") return new Response(pointer);
      if (key === "geo-public/inventory/objects/" + hash) return Response.json([id]);
      return null;
    },
  };
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pointer));
  const releaseId = Buffer.from(bytes).toString("hex");
  const manifest = { generation: 1, releaseId, cars: [{ publicId: id, carNumber: "99라1111" }], expiresMs: tomorrow() };
  await assert.rejects(
    syncLegacyRelease(db, bucket, { ...manifest, cars: [{ publicId: "v" + "b".repeat(21), carNumber: "99라1111" }] }),
  );
  await syncLegacyRelease(db, bucket, manifest);
  const pub = await approve(await cmd(boss, registration(1080)), 1080);
  assert.ok(await checkLiveListing(db, bucket, pub.listingId));
  pointer = JSON.stringify({ version: 1, routes: {}, entrypoints: { "_geo-listings.json": "f".repeat(64) } });
  assert.equal(await checkLiveListing(db, bucket, pub.listingId), null);
  await assert.rejects(syncLegacyRelease(db, bucket, { ...manifest, generation: 2 }));
  pointer = "{}";
  await assert.rejects(checkLiveListing(db, bucket, pub.listingId));
});

test("partner stock, history and inquiry reads use the same live membership and never include Suwon", async () => {
  const env = {
    GEO_DB: db, GEO_PUBLIC_BUCKET: {} as R2Bucket, GEO_PUBLIC_ORIGIN: "https://bcarmotors.com",
    GEO_PUBLIC_LIVE: "true", GEO_CHAKEY_MODE: "live", GEO_PARTNER_ENABLED: "true",
    GEO_PLATFORM_RBAC: "true", GEO_INVENTORY_ENABLED: "true", GEO_INVENTORY_VALIDITY_MS: "3600000",
  };
  const sessions = new Map<string, string>();
  for (const id of ["Aowner", "Adealer", "Asecond", "Bowner", "Bdealer"]) {
    const value = await issuePartnerSession(db, { userId: id, verifiedAt: Date.now() }, id);
    sessions.set(id, value.split(";")[0]);
  }
  const call = (who: string, path: string, body?: unknown) => serve(() => partner(
    new Request(customerOrigin + "/api/partner/" + path, {
      method: body ? "POST" : "GET",
      headers: { Cookie: sessions.get(who) ?? "", Origin: customerOrigin, "Content-Type": "application/json",
        "X-Chakey-Request": "partner" },
      body: JSON.stringify(body),
    }), env,
  ));
  const expectScope = async (who: string, expected: string[]) => {
    for (const [path, field] of [["inventory", "rows"], ["consultations?dealershipId=foreign", "consultations"]]) {
      const response = await call(who, path);
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json())[field].map(row => row.listingId).sort(), [...expected].sort());
    }
  };
  await initLegacy();
  const suwon = "v" + "c".repeat(21);
  await inquire(suwon);
  const a = await approve(await (await call("Adealer", "inventory", registration(1091))).json(), 1091);
  const second = await approve(await cmd(boss, { ...registration(1092), assignedId: "Asecond" }), 1092);
  const b = await approve(await (await call("Bowner", "inventory", registration(1093, "B"))).json(), 1093, "B");
  for (const row of [a, second, b]) await inquire(row.listingId);
  await expectScope("Aowner", [a.listingId, second.listingId]);
  await expectScope("Adealer", [a.listingId]);
  await expectScope("Asecond", [second.listingId]);
  await expectScope("Bowner", [b.listingId]);
  await expectScope("Bdealer", [b.listingId]);
  assert.equal((await call("Aowner", "inventory?history=" + b.listingId)).status, 404);
  assert.equal((await call("Bowner", "inventory", change(a, "sold"))).status, 409);
  assert.ok(await visible(a));
  const grant = await call("Aowner", "dealers/Adealer/manager-grants", {});
  assert.equal(grant.status, 201);
  await expectScope("Adealer", [a.listingId, second.listingId]);
  await q("UPDATE dealership_memberships SET state='suspended' WHERE id='Adealer'").run();
  for (const path of ["inventory", "consultations"]) assert.equal((await call("Adealer", path)).status, 401);
  await expectScope("Bowner", [b.listingId]);
  assert.equal(await q("SELECT count(*) AS n FROM legacy_consultations").first("n"), 1);
  assert.equal(await q("SELECT listing_id FROM legacy_consultations").first("listing_id"), suwon);
});

test("only the exact reserved partner ID format can trigger the new consultation gate", async () => {
  await inquire("pa" + "z".repeat(20));
  await inquire("v" + "1".repeat(21));
  await assert.rejects(inquire("p" + "1".repeat(21)), /listing_unavailable/);
  assert.equal(await q("SELECT count(*) AS n FROM legacy_consultations").first("n"), 2);
});
