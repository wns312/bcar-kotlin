import { adminOrigin, error, isAdminOrigin, json, readJson, RequestError, uuidPattern, type Env } from "./http.ts";

export interface AccessIdentity {
  issuer: string;
  subject: string;
  email: string;
  issuedAt: number;
  listed: boolean;
}

export type PlatformActor = {
  actor: string;
  identity: AccessIdentity;
  platformId?: string;
  master: boolean;
};

interface Role {
  id: string;
  can_manage_admins: number;
  can_review: number;
  email: string | null;
  changed_at: number | null;
}

// Only the dashboard landing page can bind an invitation to a verified Access subject.
// Subsequent requests always check the immutable subject, current email and grant state.
export async function platformRole(db: D1Database, identity: AccessIdentity, claim: boolean) {
  const { issuer, subject, email, issuedAt } = identity;
  const lookup = db.prepare(`SELECT p.id, p.can_manage_admins, p.can_review, g.email, g.changed_at
    FROM platform_permissions p LEFT JOIN platform_admin_grants g ON g.id=p.id
    WHERE p.issuer=? AND p.subject=? AND (g.id IS NULL OR g.enabled=1)`).bind(issuer, subject);
  let role = await lookup.first<Role>();
  if (!role && claim) {
    const pending = await db.prepare(`SELECT changed_at FROM platform_admin_grants g
      WHERE issuer=? AND email=? AND enabled=1
      AND NOT EXISTS (SELECT 1 FROM platform_accounts WHERE id=g.id)`)
      .bind(issuer, email).first<number>("changed_at");
    if (pending !== null) {
      if (issuedAt < pending) throw new RequestError(401, "reauth_required");
      await db.prepare(`INSERT INTO platform_accounts (id, issuer, subject, role, state, issued_by)
        SELECT g.id, g.issuer, ?, 'admin', 'active', g.issued_by
        FROM platform_admin_grants g JOIN platform_permissions m ON m.id=g.issued_by
        WHERE g.issuer=? AND g.email=? AND g.enabled=1 AND m.can_manage_admins
          AND m.issuer=g.issuer AND g.changed_at<=?
          AND NOT EXISTS (SELECT 1 FROM platform_accounts WHERE id=g.id)
        ON CONFLICT DO NOTHING`).bind(subject, issuer, email, issuedAt).run();
      role = await lookup.first<Role>();
    }
  }
  if (!role?.can_review || (role.email === null ? !identity.listed : role.email !== email)) {
    throw new RequestError(403, "admin_required");
  }
  if (role.changed_at !== null && issuedAt < role.changed_at) throw new RequestError(401, "reauth_required");
  return role;
}

const currentMaster = `SELECT id FROM platform_permissions
  WHERE id=? AND issuer=? AND subject=? AND can_manage_admins`;
const invalid = () => error(400, "invalid_input");

function field(input: unknown, max: number) {
  if (typeof input !== "string" || input.length > max || /[\u0000-\u001f\u007f]/.test(input)) return "";
  return input.trim();
}

export async function platformAdmins(request: Request, env: Env, actor: PlatformActor, id?: string) {
  if (env.GEO_PLATFORM_RBAC !== "true" || !isAdminOrigin(request, env) || new URL(request.url).origin !== adminOrigin) {
    return error(404, "not_found");
  }
  if (!actor.master || !actor.platformId) return error(403, "master_required");
  const db = env.GEO_DB;
  if (!db) return error(503, "database_unavailable");
  if (id !== undefined && !uuidPattern.test(id)) return error(404, "not_found");
  const { issuer, subject, issuedAt } = actor.identity;
  const master = [actor.platformId, issuer, subject];
  if (request.method === "GET") {
    if (id) {
      const { results } = await db.prepare(`SELECT h.version, h.action, h.changed_at AS changedAt,
          h.reason, h.actor_id=? AS byMe
        FROM platform_admin_history h JOIN platform_admin_grants g ON g.id=h.grant_id
        WHERE h.grant_id=? AND g.issuer=? AND EXISTS (${currentMaster})
        ORDER BY h.version DESC LIMIT 30`).bind(actor.platformId, id, issuer, ...master).all();
      return results.length ? json({ history: results }) : error(404, "not_found");
    }
    const { results } = await db.prepare(`SELECT g.id, g.display_name AS name, g.email, g.version,
        g.issued_at AS issuedAt, g.changed_at AS changedAt,
        CASE WHEN a.state='ended' THEN 'ended' WHEN g.enabled=0 THEN 'suspended'
             WHEN a.id IS NULL THEN 'pending' ELSE a.state END AS state
      FROM platform_admin_grants g LEFT JOIN platform_accounts a ON a.id=g.id
      WHERE g.issuer=? AND EXISTS (${currentMaster}) ORDER BY g.issued_at DESC, g.id`)
      .bind(issuer, ...master).all();
    return json({ admins: results });
  }

  if (request.method !== (id ? "PATCH" : "POST")) return error(405, "method_not_allowed");
  const body = await readJson(request, 2048);
  const now = Date.now();
  if (issuedAt > now || now - issuedAt > 15 * 60_000) return error(401, "reauth_required");
  const reason = field(body.reason, 200);
  if (!reason || Object.keys(body).length !== 3) return invalid();

  if (!id) {
    const name = field(body.name, 40);
    const email = field(body.email, 254).toLowerCase();
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return invalid();
    if (email === actor.identity.email) return error(409, "own_account");
    const account = await db.prepare(`INSERT INTO platform_admin_grants
        (id, issuer, email, display_name, issued_by, issued_at, changed_by, changed_at, reason)
      SELECT ?, ?, ?, ?, id, ?, id, ?, ? FROM (${currentMaster}) WHERE 1
      ON CONFLICT(issuer,email) DO NOTHING RETURNING id, version`)
      .bind(crypto.randomUUID(), issuer, email, name, now, now, reason, ...master).first();
    return account ? json(account, 201) : error(409, "already_issued");
  }

  const { action, version } = body;
  if ((action !== "restore" && action !== "suspend") ||
      typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) return invalid();
  const enabled = action === "restore" ? 1 : 0;
  const changed = await db.prepare(`UPDATE platform_admin_grants SET enabled=?, version=version+1,
      changed_by=?, changed_at=?, reason=?
    WHERE id=? AND issuer=? AND version=? AND enabled<>? AND EXISTS (${currentMaster})
      AND NOT EXISTS (SELECT 1 FROM platform_accounts a WHERE a.id=platform_admin_grants.id
        AND (a.role<>'admin' OR a.state='ended'))
    RETURNING id, version`).bind(enabled, actor.platformId, now, reason, id, issuer, version, enabled, ...master).first();
  if (changed) return json(changed);
  const existing = await db.prepare("SELECT 1 FROM platform_admin_grants WHERE id=? AND issuer=?").bind(id, issuer).first();
  return existing ? error(409, "account_changed") : error(404, "not_found");
}
