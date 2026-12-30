import { customerMode, customerOrigin, error, json, type Env } from "./http.ts";
import { carmodoo } from "./inventory/carmodoo.ts";
import { handleInventory } from "./inventory/api.ts";
import { verifyPartnerIdentity } from "./access.ts";
import { onboardingEnabled, requireFresh } from "./onboarding/shared.ts";
import { team } from "./onboarding/team.ts";
import { partnerSession } from "./partner-access.ts";

const recent = 15 * 60 * 1000;

export async function partner(request: Request, env: Env) {
  const url = new URL(request.url);
  if (url.origin !== customerOrigin || env.GEO_PARTNER_ENABLED !== "true" || customerMode(env) !== "live") {
    return error(404, "not_found");
  }
  const path = url.pathname.slice("/api/partner/".length);
  const extension = path === "inventory/carmodoo";
  if ((path === "inventory" || extension) && (env.GEO_INVENTORY_ENABLED !== "true" || env.GEO_PLATFORM_RBAC !== "true")) {
    return error(404, "not_found");
  }
  const db = env.GEO_DB;
  if (!db) return error(503, "database_unavailable");
  const onboard = onboardingEnabled(env);
  if (env.GEO_ONBOARDING_ENABLED === "true" && !onboard) return error(404, "not_found");
  const session = await partnerSession(request, db);
  const { key, role, dealershipId, membershipId, canManage } = session;
  if (onboard) {
    const { issuer, subject, email } = await verifyPartnerIdentity(request, env);
    const same = await db.prepare(`SELECT 1 FROM active_partner_sessions s JOIN partner_identities i ON s.user_id=i.id
      WHERE s.digest=? AND i.issuer=? AND i.subject=? AND i.email=?`).bind(key, issuer, subject, email).first();
    if (!same) return error(401, "login_required");
    if (path === "team") {
      if (role !== "owner") return error(403, "owner_required");
      if (request.method !== "GET") requireFresh(session.verifiedAt);
      return team(request, db, key);
    }
  } else if (await db.prepare("SELECT 1 FROM partner_applications WHERE id=?").bind(membershipId).first()) {
    // Turning onboarding off cannot turn an Access-bound session into a cookie-only session.
    return error(404, "not_found");
  }
  if (path === "inventory" || extension) {
    if (request.method === "POST" && request.headers.get("X-Chakey-Request") !== "partner") {
      return error(403, "invalid_origin");
    }
    const expected = request.headers.get("X-Chakey-Membership");
    if (expected !== null && expected !== membershipId) return error(403, "membership_changed");
    if (extension) {
      if (!onboard) return error(404, "not_found");
      return carmodoo(request, db, key, Number(env.GEO_INVENTORY_VALIDITY_MS));
    }
    return handleInventory(request, db, { kind: "partner", digest: key }, Number(env.GEO_INVENTORY_VALIDITY_MS), env.GEO_PUBLIC_BUCKET);
  }

  // Join the active session again in each query so a concurrent revocation takes effect.
  if (request.method === "GET") {
    if (path === "me") return json({ membershipId, dealershipId, role, canManage: !!canManage });
    if (path === "listings") {
      const after = url.searchParams.get("after") ?? "";
      const { results } = await db.prepare(`SELECT l.listing_id AS listingId, l.region_code AS regionCode,
          l.state, l.version, l.assigned_id AS assignedId
        FROM active_partner_sessions s JOIN listing_access a
          ON a.membership_id=s.membership_id AND a.dealership_id=s.dealership_id
        JOIN partner_listings l ON l.listing_id=a.listing_id AND l.dealership_id=s.dealership_id
        WHERE s.digest=? AND l.listing_id>? ORDER BY l.listing_id LIMIT 31`).bind(key, after).all<{ listingId: string }>();
      return json({ listings: results.slice(0, 30), next: results.length > 30 ? results[29].listingId : null });
    }
    if (path === "consultations") {
      const before = Number(url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER);
      if (!Number.isSafeInteger(before) || before < 1) return error(400, "invalid_filter");
      const { results } = await db.prepare(`SELECT c.id, c.receipt, c.listing_id AS listingId, c.contact, c.message,
          c.status, c.version, c.created_at AS createdAt, c.updated_at AS updatedAt
        FROM active_partner_sessions s JOIN consultation_access a
          ON a.membership_id=s.membership_id AND a.dealership_id=s.dealership_id
        JOIN consultations c ON c.id=a.consultation_id
        WHERE s.digest=? AND c.id<? ORDER BY c.id DESC LIMIT 31`).bind(key, before).all<{ id: number }>();
      return json({ consultations: results.slice(0, 30), next: results.length > 30 ? results[29].id : null });
    }
    return error(404, "not_found");
  }

  const target = /^dealers\/([a-zA-Z0-9:_-]{1,100})\/manager-grants(?:\/([1-9]\d*))?$/.exec(path);
  if (!target) return error(404, "not_found");
  const [, dealer, grant] = target;
  if (request.method !== (grant ? "DELETE" : "POST")) return error(405, "method_not_allowed");
  if (request.headers.get("Origin") !== customerOrigin || request.headers.get("X-Chakey-Request") !== "partner") {
    return error(403, "invalid_origin");
  }
  if (role !== "owner") return error(403, "owner_required");
  const since = Date.now() - recent;
  if (session.verifiedAt < since) return error(401, "reauth_required");

  if (grant) {
    // A delayed DELETE must never close a newer delegation to the same dealer.
    const closed = await db.prepare(`UPDATE manager_grants
      SET ended_at_ms=CAST(unixepoch('subsec') * 1000 AS INTEGER), end_reason='revoked'
      WHERE id=? AND dealership_id=? AND owner_id=? AND dealer_id=? AND ended_at_ms IS NULL
        AND EXISTS (SELECT 1 FROM active_partner_sessions
          WHERE digest=? AND membership_id=manager_grants.owner_id AND role='owner' AND verified_at_ms>=?)
      RETURNING id`).bind(grant, dealershipId, membershipId, dealer, key, since).first();
    return closed ? json(closed) : error(404, "not_found");
  }
  const created = await db.prepare(`INSERT INTO manager_grants (dealership_id, dealer_id, owner_id)
    SELECT s.dealership_id, d.id, s.membership_id FROM active_partner_sessions s
    JOIN active_memberships d ON d.dealership_id=s.dealership_id AND d.user_id<>s.user_id
    WHERE s.digest=? AND s.role='owner' AND s.verified_at_ms>=? AND d.id=? AND d.role='dealer'
    ON CONFLICT DO NOTHING RETURNING id`).bind(key, since, dealer).first();
  return created ? json(created, 201) : error(409, "invalid_delegation");
}
