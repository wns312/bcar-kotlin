import { error, json, readJson, uuidPattern, type Env } from "../http.ts";
import { verifyPartnerIdentity } from "../access.ts";
import { closePartnerSession, issuePartnerSession } from "../partner-access.ts";
import { field, invalid, onboardingEnabled, requireFresh, shape, target, write } from "./shared.ts";

const self = `SELECT i.id FROM partner_identities i JOIN partner_users u ON u.id=i.id
  WHERE i.issuer=? AND i.subject=? AND i.email=? AND u.state='active'`;

export async function account(request: Request, env: Env) {
  if (!onboardingEnabled(env)) return error(404, "not_found");
  const db = env.GEO_DB;
  if (!db) return error(503, "database_unavailable");
  const { issuer, subject, email, issuedAt } = await verifyPartnerIdentity(request, env);
  const principal = [issuer, subject, email];
  if (request.method === "GET") {
    const { results } = await db.prepare(`SELECT a.id,a.role,a.state,a.version,a.changed_ms AS changedAt,
        o.shop_name AS shopName,o.region,a.shop_id AS shopId,
        EXISTS(SELECT 1 FROM active_memberships m WHERE m.id=a.id) AS available
      FROM partner_applications a JOIN partner_applications o ON o.shop_id=a.shop_id AND o.role='owner'
      WHERE a.issuer=? AND a.email=? AND
        (a.user_id IN (${self}) OR (a.state='invited' AND o.state='active' AND NOT EXISTS (
          SELECT 1 FROM partner_identities i LEFT JOIN partner_users u ON i.id=u.id
          WHERE i.issuer=? AND i.email=? AND (i.subject<>? OR u.state<>'active'))))
      ORDER BY a.state IN ('active','invited','pending') DESC,a.changed_ms DESC LIMIT 100`)
      .bind(issuer, email, ...principal, issuer, email, subject).all();
    return json({ email, applications: results });
  }
  if (request.method !== "POST") return error(405, "method_not_allowed");
  if (request.headers.get("X-Chakey-Request") !== "partner") return error(403, "invalid_origin");
  const body = await readJson(request, 4096);
  if (body.action === "logout") {
    shape(body, "action");
    const response = json({ signedOut: true });
    response.headers.set("Set-Cookie", await closePartnerSession(request, db));
    return response;
  }
  requireFresh(issuedAt);
  if (body.action === "login") {
    shape(body, "action", "id");
    const id = field(body.id, 36, uuidPattern);
    const member = await db.prepare(`SELECT a.user_id AS userId, max(a.changed_ms,o.changed_ms) AS since
      FROM partner_applications a JOIN partner_applications o ON o.shop_id=a.shop_id AND o.role='owner'
      WHERE a.id=? AND a.state='active' AND o.state='active' AND a.user_id IN (${self})`)
      .bind(id, ...principal).first<{ userId: string; since: number }>();
    if (!member) return error(403, "membership_required");
    if (issuedAt < member.since) return error(401, "reauth_required");
    // Changing the active shop also invalidates the previous local session.
    await closePartnerSession(request, db);
    const cookie = await issuePartnerSession(db, { userId: member.userId, verifiedAt: issuedAt }, id);
    const response = json({ membershipId: id });
    response.headers.set("Set-Cookie", cookie);
    return response;
  }

  // Create an identity only for a signed application or matching invitation.
  // A changed subject or email never inherits the previous person's membership.
  const link = (condition = "1", args: (string | number)[] = []) => ({
    db, insert: db.prepare(`INSERT INTO partner_identities(id,issuer,subject,email)
      SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM partner_identities WHERE issuer=? AND subject=? AND email=?)
        AND (${condition})`).bind(crypto.randomUUID(), ...principal, ...principal, ...args),
  });
  const now = Date.now();
  if (body.action === "apply") {
    shape(body, "action", "shopName", "applicant", "region", "authority", "registration", "businessNo", "directOnly");
    if (body.directOnly !== true) invalid();
    const region = field(body.region, 5, /^[1-9]\d{4}$/);
    if (region.startsWith("4111")) return error(400, "suwon_excluded");
    const business = field(body.businessNo, 12, /^(?:\d{10}|\d{3}-\d{2}-\d{5})$/).replaceAll("-", "");
    const authority = field(body.authority, 60).replace(/\s+/g, "");
    const registration = field(body.registration, 60, /^[가-힣A-Za-z0-9 -]*\d[가-힣A-Za-z0-9 -]*$/)
      .replace(/[ -]/g, "").toUpperCase();
    return write(db.prepare(`INSERT INTO partner_applications
      (id,shop_id,role,issuer,email,user_id,applicant,shop_name,region,business_no,authority,registration,
       state,created_ms,changed_ms,actor_kind,actor_id,reason)
      SELECT ?,?,'owner',?,?,id,?,?,?,?,?,?,'pending',?,?,'applicant',id,'입점 신청 · 자사 보유 차량만 등록 동의' FROM (${self})
      RETURNING id,state,version`).bind(crypto.randomUUID(), crypto.randomUUID(), issuer, email,
        field(body.applicant, 40), field(body.shopName, 80), region, business, authority, registration,
        now, now, ...principal), true, link());
  }
  if (body.action === "accept") {
    shape(body, "action", "id", "version", "applicant");
    const match = `id=? AND version=? AND role='dealer' AND state='invited'
      AND issuer=? AND email=? AND created_ms<=? AND EXISTS (
        SELECT 1 FROM partner_applications o WHERE o.id=partner_applications.invited_by
          AND o.state='active' AND o.changed_ms<=?)`;
    const args = [...target(body), issuer, email, issuedAt, issuedAt];
    return write(db.prepare(`UPDATE partner_applications SET state='pending',version=version+1,
        applicant=?,user_id=(${self}),changed_ms=?,actor_kind='applicant',actor_id=(${self}),reason='딜러 초대 수락'
      WHERE ${match} AND EXISTS (${self}) RETURNING id,state,version`)
      .bind(field(body.applicant, 40), ...principal, now, ...principal, ...args, ...principal),
      false, link(`EXISTS (SELECT 1 FROM partner_applications WHERE ${match})`, args));
  }
  return invalid();
}
