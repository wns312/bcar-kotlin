import { customerMode, error, json, RequestError, uuidPattern, type Env } from "../http.ts";

export type Fields = Record<string, unknown>;
export const fresh = 15 * 60 * 1000;

// Do not expose either side of the pilot until a distinct Access app is configured.
export function onboardingEnabled(env: Env) {
  const aud = env.ACCESS_PARTNER_AUD?.trim();
  return customerMode(env) === "live" && env.GEO_PARTNER_ENABLED === "true" &&
    env.GEO_PLATFORM_RBAC === "true" && env.GEO_ONBOARDING_ENABLED === "true" &&
    !!aud && ![env.ACCESS_AUD?.trim(), env.ACCESS_ADMIN_AUD?.trim()].includes(aud);
}

export function invalid(): never { throw new RequestError(400, "invalid_application"); }

export function field(value: unknown, max: number, pattern?: RegExp) {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) invalid();
  const text = value.normalize("NFKC").trim();
  if (!text || text.length > max || (pattern && !pattern.test(text))) invalid();
  return text;
}

export function shape(input: Fields, ...keys: string[]) {
  if (Object.keys(input).length !== keys.length || keys.some(key => !Object.hasOwn(input, key))) invalid();
}

export function target(input: Fields) {
  if (typeof input.version !== "number" || !Number.isSafeInteger(input.version) || input.version < 1) invalid();
  return [field(input.id, 36, uuidPattern), input.version] as const;
}

export function requireFresh(issuedAt: number) {
  if (issuedAt > Date.now() || issuedAt < Date.now() - fresh) throw new RequestError(401, "reauth_required");
}

export async function write(statement: D1PreparedStatement, created = false, link?: { db: D1Database; insert: D1PreparedStatement }) {
  try {
    const row = link ? (await link.db.batch([link.insert, statement]))[1].results[0] : await statement.first();
    return row ? json(row, created ? 201 : 200) : error(409, "application_changed");
  } catch (caught) {
    if (caught instanceof Error && /UNIQUE constraint failed|invalid_transition|account_inactive|shop_approval_required|member_changed|shop_changed|invalid_application/.test(caught.message)) {
      return error(409, "application_conflict");
    }
    throw caught;
  }
}
