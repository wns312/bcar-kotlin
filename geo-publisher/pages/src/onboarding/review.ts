import { error, json, readJson, uuidPattern } from "../http.ts";
import type { AccessIdentity } from "../platform-admins.ts";
import { field, invalid, requireFresh, shape, target, write } from "./shared.ts";

// Recheck the grant in the statement that reads or changes personal information.
const reviewer = `SELECT p.id FROM platform_permissions p LEFT JOIN platform_admin_grants g ON g.id=p.id
  WHERE p.id=? AND p.issuer=? AND p.subject=? AND p.can_review
    AND ((g.id IS NULL AND ?=1) OR (g.enabled=1 AND g.email=? AND g.changed_at<=?))`;

const evidence = (value: unknown) => field(value, 96, /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/);

export async function review(request: Request, db: D1Database, actor: string, identity: AccessIdentity) {
  const { issuer, subject, issuedAt, email, listed } = identity;
  const args = [actor, issuer, subject, Number(listed), email, issuedAt];
  if (request.method === "GET") {
    const query = new URL(request.url).searchParams;
    if (query.has("history")) {
      const { results } = await db.prepare(`SELECT h.version,h.state,h.actor_kind AS actorKind,h.reason,
        h.changed_ms AS changedAt,h.actor_id=? AS byMe FROM partner_application_history h
        JOIN partner_applications a ON a.id=h.application_id
        WHERE a.id=? AND a.issuer=? AND EXISTS (${reviewer}) ORDER BY h.version DESC LIMIT 50`)
        .bind(actor, field(query.get("history"), 36, uuidPattern), issuer, ...args).all();
      return results.length ? json({ history: results }) : error(404, "not_found");
    }
    const state = query.get("state") ?? "pending";
    const before = Number(query.get("before") ?? Number.MAX_SAFE_INTEGER);
    if (!["pending","active","suspended","rejected","ended","invited","cancelled"].includes(state) ||
        !Number.isSafeInteger(before) || before < 1) invalid();
    const { results } = await db.prepare(`SELECT a.rowid AS cursor,a.id,a.version,a.state,a.role,
        a.email,a.applicant,a.shop_id AS shopId,o.shop_name AS shopName,o.business_no AS businessNo,
        o.authority,o.registration,o.region,o.applicant AS owner,o.state AS shopState,
        a.changed_ms AS changedAt,a.identity_ref AS identityRef,a.business_ref AS businessRef,
        a.registration_ref AS registrationRef
      FROM partner_applications a JOIN partner_applications o ON a.shop_id=o.shop_id AND o.role='owner'
      WHERE a.state=? AND a.issuer=? AND a.rowid<? AND EXISTS (${reviewer})
      ORDER BY a.rowid DESC LIMIT 31`).bind(state, issuer, before, ...args).all<{ cursor: number }>();
    return json({ applications: results.slice(0, 30), next: results.length > 30 ? results[29].cursor : null });
  }
  if (request.method !== "POST") return error(405, "method_not_allowed");
  requireFresh(issuedAt);
  const input = await readJson(request, 2048);
  const { action } = input;
  const base = ["action", "id", "version", "reason"];
  const approval = action === "approve";
  const owner = approval && Object.hasOwn(input, "businessRef");
  let next: string, from: string;
  if (approval) {
    shape(input, ...base, "identityRef", ...(owner ? ["businessRef", "registrationRef"] : []));
    from = "pending"; next = "active";
  } else {
    shape(input, ...base);
    if (action === "reject") { from = "pending"; next = "rejected"; }
    else if (action === "suspend") { from = "active"; next = "suspended"; }
    else if (action === "restore") { from = "suspended"; next = "active"; }
    else return invalid();
  }
  const evidenceFields = approval ? ",identity_ref=?,business_ref=?,registration_ref=?" : "";
  const refs = approval ? [evidence(input.identityRef), owner ? evidence(input.businessRef) : null,
    owner ? evidence(input.registrationRef) : null] : [];
  const role = approval ? (owner ? "owner" : "dealer") : null;
  return write(db.prepare(`UPDATE partner_applications SET state=?,version=version+1,changed_ms=?,
      actor_kind='reviewer',actor_id=?,reason=?${evidenceFields}
    WHERE id=? AND version=? AND state=? AND role=coalesce(?,role) AND issuer=? AND email<>?
      AND NOT EXISTS (SELECT 1 FROM partner_identities i WHERE i.id=partner_applications.user_id
        AND i.issuer=? AND i.subject=?)
      AND NOT EXISTS (SELECT 1 FROM partner_applications o WHERE o.shop_id=partner_applications.shop_id
        AND o.role='owner' AND o.email=?)
      AND EXISTS (${reviewer})
    RETURNING id,shop_id AS shopId,state,version`)
    .bind(next, Date.now(), actor, field(input.reason, 200), ...refs, ...target(input), from, role,
      issuer, email, issuer, subject, email, ...args));
}
