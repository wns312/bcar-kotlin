import type { CrawlerLog } from "../crawler-worker.ts";

export interface Env {
  ASSETS?: Fetcher;
  GEO_DB?: D1Database;
  GEO_CRAWLERS?: DurableObjectNamespace<CrawlerLog>;
  GEO_CRAWLER_ANALYTICS?: AnalyticsEngineDataset;
  GEO_INBOX_ENABLED?: string;
  GEO_PUSH_PUBLIC_KEY?: string;
  STAFF_PASSWORD_PEPPER?: string;
  GEO_EVENTS_ENABLED?: string;
  GEO_PUBLIC_ORIGIN?: string;
  GEO_CHAKEY_MODE?: string;
  GEO_PREVIEW_BUCKET?: R2Bucket;
  GEO_PUBLIC_BUCKET?: R2Bucket;
  GEO_PUBLIC_LIVE?: string;
  GEO_REVIEW_EMAILS?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ACCESS_ADMIN_AUD?: string;
  ACCESS_PARTNER_AUD?: string;
  GEO_ONBOARDING_ENABLED?: string;
  GEO_ONBOARDING_RELEASE?: string;
  GEO_ADMIN_RELEASE?: string;
  GEO_PLATFORM_RBAC?: string;
  GEO_PARTNER_ENABLED?: string;
  GEO_INVENTORY_ENABLED?: string;
  GEO_SHOP_MARKET_ENABLED?: string;
  GEO_INVENTORY_VALIDITY_MS?: string;
  ACCESS_ADMIN_EMAILS?: string;
  STAFF_AGENT_FUNCTION?: string;
  STAFF_AGENT_REGION?: string;
  STAFF_AGENT_ACCESS_KEY_ID?: string;
  STAFF_AGENT_SECRET_ACCESS_KEY?: string;
  AGENT_FUNCTION?: string;
  AGENT_REGION?: string;
  AGENT_ACCESS_KEY_ID?: string;
  AGENT_SECRET_ACCESS_KEY?: string;
}

export const listingIdPattern = /^[a-z][a-z0-9]{5,23}$/;
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const receiptPattern = /^BCAR-[0-9A-F]{16}$/;

export function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}

export function error(status: number, code: string): Response {
  return json({ error: code }, status);
}

export const adminOrigin = "https://admin.chakeycatch.com";
export const customerOrigin = "https://chakeycatch.com";
export function customerMode(env: Env): "verify" | "live" | undefined {
  if (env.GEO_PUBLIC_ORIGIN !== "https://bcarmotors.com" || !env.GEO_PUBLIC_BUCKET || env.GEO_PUBLIC_LIVE !== "true") return;
  if (env.GEO_CHAKEY_MODE === "verify" || env.GEO_CHAKEY_MODE === "live") return env.GEO_CHAKEY_MODE;
}

// The legacy host supports both roles. Neither new host inherits the other's APIs.
export function isAdminOrigin(request: Request, env: Env): boolean {
  const origin = new URL(request.url).origin;
  return origin === env.GEO_PUBLIC_ORIGIN || (origin === adminOrigin && customerMode(env) === "live");
}

export function isCustomerOrigin(request: Request, env: Env): boolean {
  const origin = new URL(request.url).origin;
  return origin === env.GEO_PUBLIC_ORIGIN || (origin === customerOrigin && !!customerMode(env));
}

export class RequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export async function readJson(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  if (request.headers.get("Origin") !== new URL(request.url).origin) {
    throw new RequestError(403, "invalid_origin");
  }
  if (request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new RequestError(415, "invalid_content_type");
  }
  return readJsonObject(request, maxBytes);
}

export async function readJsonObject(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  if (Number(request.headers.get("Content-Length")) > maxBytes) {
    throw new RequestError(413, "body_too_large");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError(400, "invalid_json");
  const bytes = new Uint8Array(maxBytes);
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (length + chunk.value.byteLength > maxBytes) {
        await reader.cancel();
        throw new RequestError(413, "body_too_large");
      }
      bytes.set(chunk.value, length);
      length += chunk.value.byteLength;
    }
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes.subarray(0, length)));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch (caught) {
    if (caught instanceof RequestError) throw caught;
  } finally {
    reader.releaseLock();
  }
  throw new RequestError(400, "invalid_json");
}

export async function serve(operation: () => Response | Promise<Response>): Promise<Response> {
  try {
    return await operation();
  } catch (caught) {
    if (caught instanceof RequestError) return error(caught.status, caught.code);
    console.error("GEO request failed");
    return error(503, "temporarily_unavailable");
  }
}
