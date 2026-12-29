import { calculateJwkThumbprint, importJWK, jwtVerify, SignJWT, type JWK } from "jose";
import { accessIssuer, remoteKeys } from "./src/access-keys.ts";
import { error, json, readJsonObject, serve } from "./src/http.ts";

interface Env {
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_EVALUATION_JWK: string;
  GEO_DB: D1Database;
}

async function signingKeys(input: string) {
  const jwk: JWK = JSON.parse(input);
  const { kty, n, e, d } = jwk;
  if (kty !== "RSA" || !n || !e || !d) throw new Error("Invalid evaluation key");
  const kid = await calculateJwkThumbprint({ kty, n, e });
  return { key: await importJWK(jwk, "RS256"), publicKey: { kty, n, e, kid, alg: "RS256", use: "sig" } };
}

async function allowed(db: D1Database, issuer: string, email: string) {
  return !!await db.prepare(`SELECT 1 FROM platform_admin_grants g
    LEFT JOIN platform_accounts a ON a.id=g.id
    LEFT JOIN platform_permissions m ON m.id=g.issued_by
    WHERE g.issuer=? AND g.email=? AND g.enabled=1 AND (
      (a.id IS NULL AND m.issuer=g.issuer AND m.can_manage_admins) OR
      (a.issuer=g.issuer AND a.role='admin' AND a.state='active')
    )`).bind(issuer, email).first();
}

// Access signs the incoming identity. Sign only the decision and its one-time nonce.
async function evaluate(request: Request, env: Env) {
  const path = new URL(request.url).pathname;
  if (path !== "/evaluate" && path !== "/keys") return error(404, "not_found");
  if (request.method !== (path === "/keys" ? "GET" : "POST")) return error(405, "method_not_allowed");
  const issuer = accessIssuer(env.ACCESS_TEAM_DOMAIN);
  if (!issuer || !env.ACCESS_EVALUATION_JWK || !env.GEO_DB) return error(503, "not_configured");
  if (path === "/keys") {
    const { publicKey } = await signingKeys(env.ACCESS_EVALUATION_JWK);
    return json({ keys: [publicKey] });
  }

  const { token } = await readJsonObject(request, 65536);
  if (typeof token !== "string") return error(403, "invalid_evaluation");
  const claims = (await jwtVerify(token, remoteKeys(issuer), {
    algorithms: ["RS256"], requiredClaims: ["exp", "identity", "nonce"],
  }).catch(() => null))?.payload;
  if (!claims || (claims.iss !== undefined && claims.iss !== issuer) ||
      claims.type === "app" || claims.type === "org" ||
      typeof claims.nonce !== "string" || !claims.nonce || claims.nonce.length > 1024 ||
      !claims.identity || typeof claims.identity !== "object" || !("email" in claims.identity)) {
    return error(403, "invalid_evaluation");
  }
  const email = claims.identity.email;
  if (typeof email !== "string" || !email.trim() || email.length > 254) return error(403, "invalid_evaluation");
  const success = await allowed(env.GEO_DB, issuer, email.trim().toLowerCase());
  const { key, publicKey } = await signingKeys(env.ACCESS_EVALUATION_JWK);
  const result = await new SignJWT({ success, nonce: claims.nonce })
    .setProtectedHeader({ alg: "RS256", kid: publicKey.kid })
    .setIssuedAt().setExpirationTime("60s").sign(key);
  return json({ token: result });
}

export default {
  fetch: (request: Request, env: Env) => serve(() => evaluate(request, env)),
};
