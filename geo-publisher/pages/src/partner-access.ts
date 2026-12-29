import { RequestError } from "./http.ts";

const cookieName = "__Host-chakey-partner";
const lifetime = 12 * 60 * 60 * 1000;

async function digest(token: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

// For a trusted sign-in callback only. Never accept userId or verifiedAt from an HTTP body.
export async function issuePartnerSession(
  db: D1Database, identity: { userId: string; verifiedAt: number }, membershipId: string,
) {
  const now = Date.now();
  const { userId, verifiedAt } = identity;
  if (!Number.isSafeInteger(verifiedAt) || verifiedAt > now || now - verifiedAt >= lifetime) {
    throw new RequestError(401, "reauth_required");
  }
  const token = crypto.randomUUID() + crypto.randomUUID();
  const expires = verifiedAt + lifetime;
  const result = await db.prepare(`INSERT INTO partner_sessions (digest, membership_id, verified_at_ms, expires_at_ms)
    SELECT ?, id, ?, ? FROM active_memberships WHERE user_id=? AND id=?`)
    .bind(await digest(token), verifiedAt, expires, userId, membershipId).run();
  if (!result.meta.changes) throw new RequestError(403, "membership_required");
  return `${cookieName}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${Math.floor((expires - now) / 1000)}`;
}

export async function partnerSession(request: Request, db: D1Database) {
  const cookies = (request.headers.get("Cookie") ?? "").split(";").map(value => value.trim())
    .filter(value => value.startsWith(cookieName + "="));
  const token = cookies[0]?.slice(cookieName.length + 1);
  if (cookies.length !== 1 || !/^[a-f0-9-]{72}$/.test(token)) throw new RequestError(401, "login_required");
  const key = await digest(token);
  const membership = await db.prepare(`SELECT membership_id AS membershipId, dealership_id AS dealershipId,
      role, can_manage AS canManage, verified_at_ms AS verifiedAt
    FROM active_partner_sessions WHERE digest=?`).bind(key)
    .first<{ membershipId: string; dealershipId: string; role: string; canManage: number; verifiedAt: number }>();
  if (!membership) throw new RequestError(401, "login_required");
  return { key, ...membership };
}

export async function closePartnerSession(request: Request, db: D1Database) {
  const current = await partnerSession(request, db).catch(caught => {
    if (caught instanceof RequestError && caught.status === 401) return null;
    throw caught;
  });
  if (current) await db.prepare("DELETE FROM partner_sessions WHERE digest=?").bind(current.key).run();
  return cookieName + "=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0";
}
