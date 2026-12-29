import { jwtVerify } from "jose";
import { accessIssuer, remoteKeys } from "./access-keys.ts";
import { adminOrigin, customerOrigin, RequestError, type Env } from "./http.ts";
import { platformRole, type AccessIdentity, type PlatformActor } from "./platform-admins.ts";

async function verifyAccess(request: Request, env: Env, partner = false): Promise<AccessIdentity> {
  const issuer = accessIssuer(env.ACCESS_TEAM_DOMAIN);
  const adminHost = new URL(request.url).origin === adminOrigin;
  const audience = (partner ? env.ACCESS_PARTNER_AUD : adminHost ? env.ACCESS_ADMIN_AUD ?? env.ACCESS_AUD : env.ACCESS_AUD)?.trim();
  const admins = (env.ACCESS_ADMIN_EMAILS ?? "").split(",").map(email => email.trim().toLowerCase()).filter(Boolean);
  if (!issuer || !audience || (!partner && !admins.length) ||
      (partner && [env.ACCESS_AUD?.trim(), env.ACCESS_ADMIN_AUD?.trim()].includes(audience))) {
    throw new RequestError(503, "access_unavailable");
  }
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token || token.length > 8192) throw new RequestError(401, "access_required");
  const payload = await jwtVerify(token, remoteKeys(issuer), {
    issuer,
    audience,
    algorithms: ["RS256"],
    requiredClaims: ["exp", "iat", "sub"],
  }).then(result => result.payload).catch(() => {
    throw new RequestError(401, "access_required");
  });

  const partnerAud = env.ACCESS_PARTNER_AUD?.trim();
  if (!partner && partnerAud && partnerAud !== audience && (Array.isArray(payload.aud) ? payload.aud : [payload.aud]).includes(partnerAud)) {
    throw new RequestError(401, "access_required");
  }
  if (partner && (payload.aud !== audience && (!Array.isArray(payload.aud) ||
      payload.aud.length !== 1 || payload.aud[0] !== audience))) throw new RequestError(401, "access_required");
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (payload.type !== "app" || !email || typeof payload.sub !== "string" || !payload.sub.trim() ||
      typeof payload.iat !== "number" || !Number.isSafeInteger(payload.iat) || payload.iat * 1000 > Date.now()) {
    throw new RequestError(403, partner ? "partner_identity_required" : "admin_required");
  }
  return { issuer, subject: payload.sub, issuedAt: payload.iat * 1000, email, listed: admins.includes(email) };
}

export async function verifyPartnerIdentity(request: Request, env: Env) {
  if (new URL(request.url).origin !== customerOrigin) throw new RequestError(404, "not_found");
  const identity = await verifyAccess(request, env, true);
  if (identity.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identity.email)) {
    throw new RequestError(403, "partner_identity_required");
  }
  return identity;
}

export async function verifyAdmin(request: Request, env: Env) {
  const identity = await verifyAccess(request, env);
  if (!identity.listed) throw new RequestError(403, "admin_required");
  return identity.email;
}

async function platformActor(request: Request, env: Env, landing: boolean): Promise<PlatformActor> {
  const identity = await verifyAccess(request, env);
  const enabled = env.GEO_PLATFORM_RBAC === "true";
  const adminHost = new URL(request.url).origin === adminOrigin;
  if (!identity.listed && !(enabled && adminHost && env.GEO_PUBLIC_LIVE === "true" && env.GEO_PUBLIC_BUCKET)) {
    throw new RequestError(403, "admin_required");
  }
  const actor = identity.email;
  if (!enabled && env.GEO_PARTNER_ENABLED !== "true") return { actor, identity, master: false };
  if (!env.GEO_DB) throw new RequestError(503, "database_unavailable");
  const role = await platformRole(env.GEO_DB, identity, enabled && adminHost && landing);
  return { actor, identity, platformId: role.id, master: Boolean(role.can_manage_admins) };
}

export async function verifyPlatformPage(request: Request, env: Env) {
  const { pathname, origin } = new URL(request.url);
  const operators = pathname.startsWith("/admin/platform-admins.");
  if (operators && (env.GEO_PLATFORM_RBAC !== "true" || origin !== adminOrigin)) {
    throw new RequestError(404, "not_found");
  }
  const landing = request.method === "GET" && (pathname === "/admin/" || pathname === "/admin/index.html");
  const actor = await platformActor(request, env, landing);
  if (actor.platformId && !actor.master && (operators || pathname.startsWith("/admin/accounts."))) {
    throw new RequestError(403, "master_required");
  }
  return actor;
}

export async function verifyPlatformApi(request: Request, env: Env) {
  const actor = await platformActor(request, env, false);
  if (!actor.platformId) return actor;
  const { pathname } = new URL(request.url);
  if (/^\/api\/admin\/(?:accounts|platform-admins(?:\/[a-f0-9-]+)?)\/?$/.test(pathname)) {
    if (!actor.master) throw new RequestError(403, "master_required");
  } else if (!/^\/api\/admin\/(?:agent|approvals|events|internal-browser|inventory|dealerships|listing|margins|push|consultations(?:\/BCAR-[0-9A-F]{16})?)\/?$/.test(pathname)) {
    throw new RequestError(403, "insufficient_role");
  }
  return actor;
}

export function protectAdminPage(
  response: Response, adminHost = false, actor?: PlatformActor, manageOperators = false, onboard = false,
): Response {
  // The R2 release is shared with the original host, where "/" is the customer site.
  if (adminHost && response.body && response.headers.get("Content-Type")?.startsWith("text/html")) {
    response = new HTMLRewriter()
      .on('a[href="/"], a[href^="/cars/"]', { element(link) {
        link.setAttribute("href", customerOrigin + link.getAttribute("href"));
      } })
      .on('.share a[href="/staff/"]', { element(link) {
        link.setInnerContent(adminOrigin + "/staff/");
      } })
      .on("#account-admin", { element(link) {
        if (onboard && actor?.platformId) {
          link.before('<a class="header-contact" href="/admin/dealerships/">상사 관리</a>', { html: true });
        }
        if (actor?.master && manageOperators) link.setAttribute("href", "/admin/platform-admins.html");
        // Older dashboards still look this element up unconditionally.
        else if (actor?.platformId && !actor.master) link.replace('<template id="account-admin"></template>', { html: true });
      } })
      .on("#platform-link", { element(link) {
        if (actor?.master && manageOperators) link.removeAttribute("hidden");
      } })
      .transform(response);
  }
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.set("X-Robots-Tag", "noindex, nofollow");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Security-Policy", "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  return new Response(response.body, { status: response.status, headers });
}
