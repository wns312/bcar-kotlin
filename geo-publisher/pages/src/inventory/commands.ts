import { RequestError, uuidPattern } from "../http.ts";

import { saveVehicle, vehicleProfile } from "./vehicle.ts";
import type { AccessIdentity } from "../platform-admins.ts";

export type Session =
  | { kind: "partner"; digest: string }
  | { kind: "reviewer"; platformId: string; identity: AccessIdentity };
type Fields = Record<string, unknown>;
const keyPattern = /^[A-Za-z0-9_-][A-Za-z0-9._:-]{0,95}$/;
const listingPattern = /^p[a-f0-9]{21}$/;

function reject(): never {
  throw new RequestError(400, "invalid_inventory_command");
}

function shape(input: Fields, ...fields: string[]) {
  if (fields.length !== Object.keys(input).length || fields.some((k) => !Object.hasOwn(input, k))) reject();
}

function key(value: unknown, pattern = keyPattern): string {
  if (typeof value !== "string" || !pattern.test(value)) reject();
  return value;
}

function positive(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) reject();
  return value;
}

export function plateKey(value: unknown) {
  if (typeof value !== "string" || value.length > 24) reject();
  return key(value.normalize("NFC").replace(/\s/g, ""), /^(?:[가-힣]{2})?[0-9]{2,3}[가-힣][0-9]{4}$/u);
}

export function directStock(input: Fields) {
  if (input.confirmed !== true || input.trade !== "direct") reject();
  return {
    ownerAgencyKey: key(input.ownerAgencyKey),
    externalId: key(input.externalId),
    presentation: key(input.presentation, /^(?=.*[0-9])[가-힣A-Za-z0-9-]{1,48}$/u),
    plate: plateKey(input.plate),
    trade: "direct",
    priceManwon: positive(input.priceManwon, 10000000),
  };
}

function parseCommand(input: Fields, validityMs: number) {
  const { requestId, action } = input;
  const base = ["requestId", "action", "listingId", "version"];
  const common = { requestId: key(requestId, uuidPattern), action: key(action) };
  const current = () => ({ ...common, id: key(input.listingId, listingPattern), version: positive(input.version) });
  switch (action) {
    case "register": {
      shape(
        input,
        "requestId",
        "action",
        "bindingId",
        "ownerAgencyKey",
        "externalId",
        "presentation",
        "plate",
        "assignedId",
        "regionCode",
        "trade",
        "priceManwon",
        "confirmed",
        ...(Object.hasOwn(input,"vehicle") ? ["vehicle"] : []),
      );
      const { trade, priceManwon, ...identity } = directStock(input);
      return {
        ...common,
        id: null,
        version: 0,
        data: {
          bindingId: key(input.bindingId),
          ...identity,
          regionCode: key(input.regionCode, /^[0-9]{5}$/),
          assignedId: input.assignedId === null ? null : key(input.assignedId),
          trade,
          priceManwon,
          validityMs: positive(validityMs),
        },
      };
    }
    case "price":
      shape(input, ...base, "priceManwon");
      return { ...current(), data: { priceManwon: positive(input.priceManwon, 10000000) } };
    case "renew":
      shape(input, ...base, "confirmed");
      if (input.confirmed !== true) reject();
      return { ...current(), data: { validityMs: positive(validityMs) } };
    case "approve":
      shape(input, ...base, "vehicleKey", "ownerId", "ownershipRef", "rightsRef");
      return {
        ...current(),
        data: {
          vehicleKey: key(input.vehicleKey, /^[a-f0-9]{64}$/),
          ownerId: key(input.ownerId),
          ownershipRef: key(input.ownershipRef),
          rightsRef: key(input.rightsRef),
        },
      };
    case "unblock":
    case "block":
      shape(input, ...base, "reasonRef");
      return { ...current(), data: { reasonRef: key(input.reasonRef) } };
    case "withdraw":
    case "sold":
    case "return":
    case "reserve":
      shape(input, ...base);
      return { ...current(), data: {} };
    default:
      return reject();
  }
}

// The caller supplies an authenticated session reference, never an actor or dealership from the body.
export function actor(session: Session) {
  if (session.kind === "partner") {
    return {
      sql: "SELECT membership_id AS id,dealership_id FROM active_partner_sessions WHERE digest=?",
      args: [session.digest],
    };
  }
  // Re-check grant state and issuance time in the transaction, including after a suspend/restore.
  const { issuer, subject, email, listed, issuedAt } = session.identity;
  return {
    sql: `SELECT p.id, NULL AS dealership_id FROM platform_permissions p
      LEFT JOIN platform_admin_grants g ON g.id=p.id
      WHERE p.id=? AND p.issuer=? AND p.subject=? AND p.can_review
        AND ((g.id IS NULL AND ?=1) OR (g.enabled=1 AND g.email=? AND g.changed_at<=?))`,
    args: [session.platformId, issuer, subject, listed ? 1 : 0, email, issuedAt],
  };
}

async function fingerprint(command: ReturnType<typeof parseCommand>) {
  // Policy changes must not alter the outcome of a previously acknowledged request.
  const bytes = new TextEncoder().encode(JSON.stringify(command, (k, v) => (k === "validityMs" ? undefined : v)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, "0")).join("");
}

export async function inventoryCommand(db: D1Database, session: Session, input: Fields, validityMs: number, releaseId?: string) {
  const cmd = parseCommand(input, validityMs);
  if ((session.kind === "reviewer") !== ["approve", "block", "unblock"].includes(cmd.action)) {
    throw new RequestError(403, "inventory_denied");
  }
  const id = cmd.id ?? "p" + crypto.randomUUID().replaceAll("-", "").slice(0, 21);
  const who = actor(session);
  const vehicle = cmd.id===null && Object.hasOwn(input,"vehicle") ? await vehicleProfile(input.vehicle) : null;
  if (vehicle) Object.assign(cmd.data,{vehicleHash:vehicle.hash});
  const hash = await fingerprint(cmd);
  const tenant =
    session.kind === "partner" ? "a.dealership_id" : "(SELECT dealership_id FROM inventory_stock WHERE listing_id=?)";
  const args = session.kind === "partner" ? [] : [id];
  // The preview can only see assigned rows. Serialize competing registrations
  // for one active Carmodoo reference, even across dealers with different plates.
  // A retry still reads its own prior event by fingerprint below.
  const guard = cmd.id === null ? {
    sql: `NOT EXISTS (SELECT 1 FROM inventory_stock s JOIN inventory_bindings b ON b.id=s.binding_id
      WHERE b.source='carmodoo' AND s.binding_id=? AND s.external_id=?
        AND s.stock_state NOT IN ('sold','returned','withdrawn'))`,
    args: [cmd.data.bindingId, cmd.data.externalId],
  } : { sql: "1", args: [] };
  // HTTP reviewers must have read the same live R2 generation as the D1
  // snapshot checked by the approval trigger, including under concurrent refresh.
  const release = cmd.action === "approve" && releaseId !== undefined;
  // D1 batch is transactional. Resolve live authority inside the INSERT, including on retries.
  const write = db
    .prepare(
      `INSERT INTO inventory_events(actor_kind,actor_id,dealership_id,request_id,
      fingerprint,listing_id,action,expected_version,data)
    SELECT ?,a.id,${tenant},?,?,?,?,?,? FROM (${who.sql}) a WHERE ${guard.sql}
      ${release ? "AND EXISTS (SELECT 1 FROM inventory_legacy_head WHERE release_id=?)" : ""}
    ON CONFLICT(actor_kind,actor_id,request_id) DO NOTHING`,
    )
    .bind(
      session.kind,
      ...args,
      cmd.requestId,
      hash,
      id,
      cmd.action,
      cmd.version,
      JSON.stringify(cmd.data),
      ...who.args,
      ...guard.args,
      ...(release ? [releaseId] : []),
    );
  const read = db
    .prepare(
      `SELECT e.listing_id AS listingId, e.seq AS eventId, l.version, s.stock_state AS state
    FROM inventory_events e JOIN (${who.sql}) a ON e.actor_id=a.id
    JOIN partner_listings l ON e.listing_id=l.listing_id JOIN inventory_stock s ON s.listing_id=l.listing_id
    WHERE e.actor_kind=? AND e.request_id=? AND e.fingerprint=? AND
      (a.dealership_id IS NULL OR EXISTS (SELECT 1 FROM listing_access x WHERE x.membership_id=a.id AND x.listing_id=l.listing_id))`,
    )
    .bind(...who.args, session.kind, cmd.requestId, hash);
  const [insert, result] = await db
    .batch<{ listingId: string; eventId: number; version: number; state: string }>([write, read, ...(vehicle ? [saveVehicle(db,vehicle,id)] : [])])
    .catch(inventoryFailure);
  const row = result.results[0];
  if (!row && release) throw new RequestError(409, "inventory_conflict");
  if (!row) throw new RequestError(403, "inventory_denied");
  return { ...row, replayed: !insert.meta.changes };
}

// A reviewer can attest ownership of a single version. This never approves the
// partner listing for public traffic or touches the current Suwon listing.
export async function reviewOwner(db: D1Database, session: Session, input: Fields, releaseId: string | null) {
  if (session.kind !== "reviewer") throw new RequestError(403, "inventory_denied");
  const { brokerId, sourceRelease, ...approval } = input;
  if (approval.action !== "reviewOwner") reject();
  const cmd = parseCommand({ ...approval, action: "approve" }, 0);
  if (cmd.action !== "approve") return reject();
  const { vehicleKey, ownerId, ownershipRef, rightsRef } = cmd.data;
  const broker = key(brokerId, /^v[a-f0-9]{21}$/);
  if (!releaseId || sourceRelease !== releaseId) throw new RequestError(409, "inventory_snapshot_required");
  const who = actor(session);
  const match = [cmd.id, cmd.version, releaseId, broker, ownerId];
  const proof = [cmd.requestId, vehicleKey, ownershipRef, rightsRef];
  const write = db.prepare(`INSERT INTO inventory_owner_reviews
      (listing_id,version,release_id,broker_id,reviewer_id,request_id,vehicle_key,ownership_ref,rights_ref)
    SELECT c.listing_id,c.version,c.release_id,c.broker_id,a.id,?,?,?,?
    FROM (${who.sql}) a JOIN inventory_owner_candidates c
    WHERE c.listing_id=? AND c.version=? AND c.release_id=? AND c.broker_id=? AND c.dealership_id=?
    ON CONFLICT(reviewer_id,request_id) DO NOTHING`)
    .bind(...proof, ...who.args, ...match);
  const read = db.prepare(`SELECT v.listing_id AS listingId,v.version
    FROM (${who.sql}) a JOIN inventory_owner_reviews r ON r.reviewer_id=a.id
    JOIN inventory_owner_verified v USING(listing_id,version,release_id,broker_id)
    WHERE v.listing_id=? AND v.version=? AND v.release_id=? AND v.broker_id=? AND v.dealership_id=?
      AND r.request_id=? AND r.vehicle_key=? AND r.ownership_ref=? AND r.rights_ref=?`)
    .bind(...who.args, ...match, ...proof);
  const [insert, result] = await db.batch<{ listingId: string; version: number }>([write, read]).catch(inventoryFailure);
  if (!result.results.length) throw new RequestError(409, "inventory_conflict");
  return { ...result.results[0], replayed: !insert.meta.changes };
}

export function inventoryFailure(err: unknown): never {
  const text = String(err);
  if (
    /constraint|invalid_binding|closed_presentation|stock_unavailable|membership_required|access_denied|invalid_assignee|invalid_approval|publication_blocked|duplicate_request|cannot_release_hold/i.test(
      text,
    )
  ) {
    throw new RequestError(409, "inventory_conflict");
  }
  throw new RequestError(503, "inventory_unavailable");
}

export async function manageBinding(db: D1Database, session: Session, input: Fields) {
  if (session.kind !== "reviewer") throw new RequestError(403, "inventory_denied");
  const who = actor(session);
  const id = key(input.bindingId);
  if (input.action === "revoke") {
    shape(input, "action", "bindingId");
    const r = await db
      .prepare(
        `UPDATE inventory_bindings SET revoked_ms=CAST(unixepoch('subsec')*1000 AS INTEGER),
      revoked_by=(SELECT id FROM (${who.sql})) WHERE id=? AND revoked_ms IS NULL AND EXISTS (${who.sql})`,
      )
      .bind(...who.args, id, ...who.args)
      .run()
      .catch(inventoryFailure);
    if (r.meta.changes !== 1) throw new RequestError(403, "inventory_denied");
    return { revoked: true };
  }
  shape(
    input,
    "action",
    "bindingId",
    "source",
    "externalAgency",
    "dealershipId",
    "contactRef",
    "evidenceRef",
    "expiresMs",
  );
  if (input.action !== "bind" || !["carmodoo", "manual"].includes(key(input.source))) reject();
  const result = await db
    .prepare(
      `INSERT INTO inventory_bindings
    (id,dealership_id,source,external_agency,evidence_ref,contact_ref,verified_by,expires_ms)
    SELECT ?, d.id, ?, ?, ?, ?, a.id, ? FROM (${who.sql}) a JOIN dealerships d
    ON d.id=? AND d.state='active' AND substr(d.region_code,1,4)<>'4111'
    WHERE ? > unixepoch('subsec')*1000`,
    )
    .bind(
      id,
      key(input.source),
      key(input.externalAgency),
      key(input.evidenceRef),
      key(input.contactRef),
      positive(input.expiresMs),
      ...who.args,
      key(input.dealershipId),
      positive(input.expiresMs),
    )
    .run()
    .catch(inventoryFailure);
  if (!result.meta.changes) throw new RequestError(403, "inventory_denied");
  return { bindingId: id };
}

export async function listInventory(db: D1Database, session: Session, after = "") {
  const who = actor(session);
  if (after) key(after, listingPattern);
  const auth = db.prepare(`SELECT 1 FROM (${who.sql})`).bind(...who.args);
  const query = db
    .prepare(
      `SELECT l.listing_id AS listingId, l.version, l.plate_key AS plate,
    l.dealership_id AS dealershipId, s.stock_state AS state, s.presentation, s.price_manwon AS priceManwon,
    s.confirmed_ms AS confirmedMs, s.until_ms AS untilMs, s.external_id AS externalId, s.binding_id AS bindingId,
    p.listing_id IS NOT NULL AS eligible
    FROM (${who.sql}) a JOIN inventory_stock s ON a.dealership_id IS NULL OR a.dealership_id=s.dealership_id
    JOIN partner_listings l ON l.listing_id=s.listing_id LEFT JOIN inventory_public p ON p.listing_id=l.listing_id
    WHERE l.listing_id>? AND (a.dealership_id IS NULL OR EXISTS (SELECT 1 FROM listing_access x
      WHERE x.membership_id=a.id AND x.listing_id=l.listing_id)) ORDER BY l.listing_id LIMIT 51`,
    )
    .bind(...who.args, after);
  const [authority, result] = await db.batch<{ listingId: string }>([auth, query]).catch(inventoryFailure);
  if (!authority.results.length) throw new RequestError(403, "inventory_denied");
  const rows = result.results.slice(0, 50);
  return { rows, next: result.results.length > rows.length ? rows.at(-1)?.listingId : undefined };
}

// Only lifecycle details for the current listing. Never return proof references,
// reviewer identities, contact routing, request payloads or cross-dealership history.
export async function inventoryHistory(db: D1Database, session: Session, listingId: string, before = "") {
  const who = actor(session);
  key(listingId, listingPattern);
  if (before) key(before, /^[1-9][0-9]{0,15}$/);
  const cursor = before ? positive(Number(before)) : Number.MAX_SAFE_INTEGER;
  const result = await db.prepare(`WITH timeline AS (
    SELECT row_number() OVER (ORDER BY e.anchor,e.step) AS position,
      CASE WHEN e.step=0 THEN e.anchor ELSE -e.step END AS eventId, e.action,
      e.recorded_ms AS recordedMs, e.price_manwon AS priceManwon, e.reason
    FROM (${who.sql}) a JOIN inventory_activity e ON e.listing_id=?
    WHERE a.dealership_id IS NULL OR EXISTS (SELECT 1 FROM listing_access x
      WHERE x.membership_id=a.id AND x.dealership_id=a.dealership_id AND x.listing_id=e.listing_id)
    ) SELECT * FROM timeline WHERE position<? ORDER BY position DESC LIMIT 51`)
    .bind(...who.args, listingId, cursor)
    .all<{ position: number }>()
    .catch(inventoryFailure);
  if (!result.results.length && !before) throw new RequestError(404, "inventory_not_found");
  const rows = result.results.slice(0, 50);
  return { rows, next: result.results.length > rows.length ? rows.at(-1)?.position : undefined };
}

// Only a manager can reassign a live vehicle. Rejection is a review hold,
// with a fixed partner-visible reason and a separate reviewer-only release.
export async function decideStock(db: D1Database, session: Session, input: Fields) {
  const action = key(input.action, /^(assign|reject|pause|vehicle)$/);
  const assign = action === "assign";
  if ((action === "reject") !== (session.kind === "reviewer")) throw new RequestError(403, "inventory_denied");
  const extra = action==="vehicle" ? ["vehicle"] : assign ? ["assignedId"] : action === "reject" ? ["reason"] : [];
  shape(input, "action", "listingId", "version", "requestId", ...extra);
  const id = key(input.listingId, listingPattern);
  const version = positive(input.version);
  const requestId = key(input.requestId, uuidPattern);
  const assigned = !assign || input.assignedId === null ? null : key(input.assignedId);
  const reason = action !== "reject" ? null : key(input.reason, /^(ownership|rights|identity|duplicate|price)$/);
  const who = actor(session);
  const vehicle = action==="vehicle" ? await vehicleProfile(input.vehicle) : null;
  const params = [session.kind,requestId,action,version,assigned,reason,vehicle?.hash ?? null];
  const insert = db.prepare(`INSERT INTO inventory_decisions
      (listing_id,prior_event,actor_id,actor_kind,request_id,action,expected_version,assigned_id,reason,vehicle_hash)
    SELECT l.listing_id,(SELECT max(seq) FROM inventory_events WHERE listing_id=l.listing_id),a.id,?,?,?,?,?,?,?
    FROM (${who.sql}) a JOIN partner_listings l ON l.listing_id=?
    WHERE a.dealership_id IS NULL OR EXISTS (SELECT 1 FROM listing_access x WHERE x.listing_id=l.listing_id
      AND x.membership_id=a.id AND x.dealership_id=a.dealership_id ${assign ? "AND x.can_manage" : ""})
    ON CONFLICT(actor_kind,actor_id,request_id) DO NOTHING`).bind(...params,...who.args,id);
  const read = db.prepare(`SELECT l.listing_id AS listingId,l.version,s.stock_state AS state
    FROM (${who.sql}) a JOIN inventory_decisions d ON d.actor_id=a.id
    JOIN partner_listings l ON l.listing_id=d.listing_id JOIN inventory_stock s ON s.listing_id=l.listing_id
    WHERE d.actor_kind=? AND d.request_id=? AND d.action=? AND d.expected_version=?
      AND d.assigned_id IS ? AND d.reason IS ? AND d.vehicle_hash IS ? AND d.listing_id=?
      AND (a.dealership_id IS NULL OR EXISTS (SELECT 1 FROM listing_access x WHERE x.listing_id=l.listing_id
        AND x.membership_id=a.id AND x.dealership_id=a.dealership_id ${assign ? "AND x.can_manage" : ""}))`)
    .bind(...who.args,...params,id);
  const statements = [insert,read];
  if (vehicle && session.kind==="partner") {
    statements.push(saveVehicle(db,vehicle,id,{digest:session.digest,requestId,version}));
  }
  const [write, result] = await db.batch<{ listingId:string; version:number; state:string }>(statements).catch(inventoryFailure);
  if (!result.results.length) throw new RequestError(403, "inventory_denied");
  return { ...result.results[0], replayed: !write.meta.changes };
}
