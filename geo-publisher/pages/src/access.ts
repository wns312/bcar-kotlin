import { createRemoteJWKSet, jwtVerify } from "jose";
import type { JWTVerifyGetKey } from "jose";
import { adminOrigin, customerOrigin, RequestError } from "./http.ts";
import type { Env } from "./http.ts";

const keySets = new Map<string, JWTVerifyGetKey>();

function remoteKeys(issuer: string): JWTVerifyGetKey {
  let keys = keySets.get(issuer);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(issuer + "/cdn-cgi/access/certs"), { timeoutDuration: 2500 });
    keySets.set(issuer, keys);
  }
  return keys;
}

export async function verifyAdmin(request: Request, env: Env): Promise<string> {
  const issuer = env.ACCESS_TEAM_DOMAIN?.trim();
  const audience = env.ACCESS_AUD?.trim();
  const admins = (env.ACCESS_ADMIN_EMAILS ?? "").split(",").map(email => email.trim().toLowerCase()).filter(Boolean);
  if (!issuer || !/^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cloudflareaccess\.com$/.test(issuer) ||
      !audience || !admins.length) {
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

  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (payload.type !== "app" || !admins.includes(email)) {
    throw new RequestError(403, "admin_required");
  }
  return email;
}

export function protectAdminPage(response: Response, adminHost = false): Response {
  // The R2 release is shared with the original host, where "/" is the customer site.
  if (adminHost && response.body && response.headers.get("Content-Type")?.startsWith("text/html")) {
    response = new HTMLRewriter()
      .on('a[href="/"], a[href^="/cars/"]', { element(link) {
        link.setAttribute("href", customerOrigin + link.getAttribute("href"));
      } })
      .on('.share a[href="/staff/"]', { element(link) {
        link.setInnerContent(adminOrigin + "/staff/");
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
