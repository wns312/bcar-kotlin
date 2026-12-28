import { error, isAdminOrigin, json, readJson, RequestError } from "./http.ts";
import type { Env } from "./http.ts";

const cookie = "__Host-bcar-staff";
const lifetime = 12 * 60 * 60;
const windowMs = 10 * 60 * 1000;
const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text);
const encode = (data: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(data)));
const random = () => encode(crypto.getRandomValues(new Uint8Array(32)).buffer);
const digest = async (value: string) => encode(await crypto.subtle.digest("SHA-256", bytes(value)));
const usernamePattern = /^[a-z0-9][a-z0-9._-]{2,31}$/;

function config(env: Env) {
  if (!env.GEO_DB || !env.GEO_PUBLIC_BUCKET || env.GEO_PUBLIC_LIVE !== "true" ||
      !env.STAFF_PASSWORD_PEPPER || env.STAFF_PASSWORD_PEPPER.length < 32) {
    throw new RequestError(503, "staff_unavailable");
  }
  return { db: env.GEO_DB, pepper: env.STAFF_PASSWORD_PEPPER };
}

// Use Workers' native PBKDF2 iteration ceiling and a separate Pages secret.
// Only the salt and the MAC of the derived bytes are kept in the database.
async function verifier(password: string, salt: string, pepper: string, check?: string) {
  const material = await crypto.subtle.importKey("raw", bytes(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2", hash: "SHA-256", iterations: 100000, salt: bytes(salt),
  }, material, 256);
  const mac = await crypto.subtle.importKey("raw", bytes(pepper), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  if (check !== undefined) {
    return crypto.subtle.verify("HMAC", mac, Uint8Array.from(atob(check), c => c.charCodeAt(0)), bits);
  }
  return encode(await crypto.subtle.sign("HMAC", mac, bits));
}

function normalize(value: unknown) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function sessionCookie(token: string) {
  return cookie + "=" + token + "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=" + (token ? lifetime : 0);
}

async function sessionDigest(request: Request) {
  const token = request.headers.get("Cookie")?.split(";").map(v => v.trim())
    .find(s => s.startsWith(cookie + "="))?.slice(cookie.length + 1);
  return token && /^[a-zA-Z0-9+/]{43}=$/.test(token) ? digest(token) : null;
}

export async function staffActor(request: Request, env: Env) {
  const { db } = config(env);
  const id = await sessionDigest(request);
  if (!id) return null;
  return db.prepare(`SELECT a.id FROM staff_sessions s JOIN staff_accounts a ON a.id=s.account
    WHERE s.digest=? AND s.expires_at>?`).bind(id, Date.now()).first<string>("id");
}

// Both counters are reserved before password verification, including for unknown accounts.
async function limit(db: D1Database, request: Request, username: string) {
  const now = Date.now();
  const ip = await digest(request.headers.get("CF-Connecting-IP") || "unknown");
  const account = "user:" + await digest(username);
  const reserve = (bucket: string, max: number) => db.prepare(`INSERT INTO staff_login_limits VALUES(?,1,?)
    ON CONFLICT(bucket) DO UPDATE SET attempts=attempts+1 WHERE attempts<?`)
    .bind(bucket, now + windowMs, max);
  const [, address, user] = await db.batch([
    db.prepare("DELETE FROM staff_login_limits WHERE expires_at<=?").bind(now),
    reserve("ip:" + ip, 25), reserve(account, 8),
  ]);
  if (!address.meta.changes || !user.meta.changes) throw new RequestError(429, "too_many_attempts");
  return account;
}

export async function staffSession(request: Request, env: Env, logout: boolean) {
  if (request.method !== "POST") return error(405, "method_not_allowed");
  const { db, pepper } = config(env);
  const input = await readJson(request, 2048);
  const previous = await sessionDigest(request);
  if (logout) {
    if (previous) await db.prepare("DELETE FROM staff_sessions WHERE digest=?").bind(previous).run();
    const result = json({ signedIn: false });
    result.headers.set("Set-Cookie", sessionCookie(""));
    return result;
  }
  const username = normalize(input.username);
  const password = input.password;
  if (!usernamePattern.test(username) || typeof password !== "string" || !password.length || password.length > 128) {
    return error(401, "invalid_login");
  }
  const bucket = await limit(db, request, username);
  const row = await db.prepare("SELECT id,salt,verifier FROM staff_accounts WHERE username=?")
    .bind(username).first<{ id: string; salt: string; verifier: string }>();
  const ok = await verifier(password, row?.salt ?? random(), pepper, row?.verifier ?? random());
  if (!ok || !row) return error(401, "invalid_login");
  const token = random();
  const now = Date.now();
  const results = await db.batch([
    db.prepare("DELETE FROM staff_sessions WHERE expires_at<=?").bind(now),
    db.prepare("DELETE FROM staff_sessions WHERE digest=?").bind(previous),
    db.prepare("DELETE FROM staff_login_limits WHERE bucket=?").bind(bucket),
    db.prepare(`INSERT INTO staff_sessions(digest,account,expires_at)
      SELECT ?,id,? FROM staff_accounts WHERE id=?`).bind(await digest(token), now + lifetime * 1000, row.id),
  ]);
  if (!results[3].meta.changes) return error(401, "invalid_login");
  const result = json({ signedIn: true });
  result.headers.set("Set-Cookie", sessionCookie(token));
  return result;
}

// This handler is mounted exclusively under the Access JWT middleware.
export async function accounts(request: Request, env: Env, owner: string) {
  if (!env.GEO_PUBLIC_BUCKET || !isAdminOrigin(request, env)) return error(404, "not_found");
  const { db, pepper } = config(env);
  if (request.method === "GET") {
    const { results } = await db.prepare("SELECT id,username,updated_at AS updatedAt FROM staff_accounts ORDER BY username").all();
    return json({ accounts: results });
  }
  if (request.method !== "POST") return error(405, "method_not_allowed");
  const { action, id, password, username: raw } = await readJson(request, 2048);
  const username = normalize(raw);
  if (!usernamePattern.test(username) || (action !== "create" && action !== "reset" && action !== "delete")) {
    return error(400, "invalid_account");
  }
  const nextId = "staff:" + crypto.randomUUID();
  const salt = random();
  const now = Date.now();
  let hash;
  if (action !== "delete") {
    if (typeof password !== "string" || password.trim().length < 12 || password.length > 128 ||
        normalize(password) === username) return error(400, "invalid_password");
    hash = await verifier(password, salt, pepper);
  }
  if (action === "create") {
    const created = await db.prepare(`INSERT INTO staff_accounts(id,username,salt,verifier,updated_at,updated_by)
      VALUES(?,?,?,?,?,?) ON CONFLICT(username) DO NOTHING`).bind(nextId, username, salt, hash, now, owner).run();
    return created.meta.changes ? json({ saved: true }, 201) : error(409, "duplicate_account");
  }
  if (typeof id !== "string" || !/^staff:[a-f0-9-]{36}$/.test(id)) return error(400, "invalid_account");
  // Match the version displayed to the owner. A reset rotates the actor ID so an
  // in-flight login or stale push registration cannot outlive the credential.
  const change = action === "delete"
    ? db.prepare("DELETE FROM staff_accounts WHERE id=? AND username=?").bind(id, username)
    : db.prepare(`UPDATE staff_accounts SET id=?,salt=?,verifier=?,updated_at=?,updated_by=?
        WHERE id=? AND username=?`).bind(nextId, salt, hash, now, owner, id, username);
  const match = " IN (SELECT id FROM staff_accounts WHERE id=? AND username=?)";
  const results = await db.batch([
    db.prepare("DELETE FROM staff_sessions WHERE account" + match).bind(id, username),
    db.prepare("DELETE FROM consultation_push_devices WHERE actor" + match).bind(id, username),
    change,
  ]);
  return results[2].meta.changes ? json({ saved: true }) : error(409, "stale_account");
}
