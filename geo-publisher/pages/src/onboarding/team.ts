import { error, json, readJson } from "../http.ts";
import { field, fresh, invalid, shape, target, write } from "./shared.ts";

// Always derive the shop from this session, including on retries.
const owner = `SELECT s.membership_id,s.dealership_id,i.issuer,i.email FROM active_partner_sessions s
  JOIN partner_identities i ON s.user_id=i.id
  WHERE s.digest=? AND s.role='owner'`;

export async function team(request: Request, db: D1Database, digest: string) {
  if (request.method === "GET") {
    const { results } = await db.prepare(`SELECT a.id,a.applicant,a.email,a.state,a.version,g.id AS grantId
      FROM (${owner}) s JOIN partner_applications a ON a.shop_id=s.dealership_id AND a.invited_by=s.membership_id
      LEFT JOIN manager_grants g ON g.dealer_id=a.id AND g.owner_id=s.membership_id AND g.ended_at_ms IS NULL
      WHERE a.role='dealer' AND a.state IN ('invited','pending','active','suspended')
      ORDER BY a.created_ms DESC LIMIT 200`).bind(digest).all();
    return json({ dealers: results });
  }
  if (request.method !== "POST") return error(405, "method_not_allowed");
  if (request.headers.get("X-Chakey-Request") !== "partner") return error(403, "invalid_origin");
  const body = await readJson(request, 1024);
  const now = Date.now();
  const recent = owner + " AND s.verified_at_ms>=?";
  if (body.action === "invite") {
    shape(body, "action", "email");
    const email = field(body.email, 254, /^[^\s@]+@[^\s@]+\.[^\s@]+$/).toLowerCase();
    return write(db.prepare(`INSERT INTO partner_applications
      (id,shop_id,role,issuer,email,invited_by,state,created_ms,changed_ms,actor_kind,actor_id,reason)
      SELECT ?,dealership_id,'dealer',issuer,?,membership_id,'invited',?,?,'owner',membership_id,'딜러 초대'
      FROM (${recent}) WHERE email<>? RETURNING id,state,version`)
      .bind(crypto.randomUUID(), email, now, now, digest, now - fresh, email), true);
  }
  if (body.action === "cancel" || body.action === "end") {
    shape(body, "action", "id", "version", "reason");
    const state = body.action === "cancel" ? "cancelled" : "ended";
    return write(db.prepare(`UPDATE partner_applications SET state=?,version=version+1,
        changed_ms=?,actor_kind='owner',actor_id=invited_by,reason=?
      WHERE id=? AND version=? AND role='dealer' AND EXISTS (
        SELECT 1 FROM (${recent}) WHERE membership_id=invited_by AND dealership_id=shop_id)
      RETURNING id,state,version`).bind(state, now, field(body.reason, 200), ...target(body), digest, now - fresh));
  }
  return invalid();
}
