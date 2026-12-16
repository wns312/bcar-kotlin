import { listingIdPattern, uuidPattern } from "./http.ts";

export const channels = [
  "direct", "naver", "google", "daum", "bing", "kakao", "instagram", "facebook", "youtube",
  "chatgpt", "perplexity", "gemini", "claude", "copilot", "pickle", "external", "other",
];
const media = ["unknown", "search", "social", "referral", "ai", "cpc", "display", "email", "qr", "campaign"];

interface Visit {
  id: string;
  step: number;
  visitorId?: string;
  channel: string;
  medium: string;
  entryPage: string;
  entryListing?: string;
  campaign?: string;
}

export function isVisit(value: unknown): value is Visit {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const visit = value as Visit;
  return Object.keys(visit).every(key => ["id", "visitorId", "step", "channel", "medium", "entryPage", "entryListing", "campaign"].includes(key))
    && typeof visit.id === "string" && uuidPattern.test(visit.id)
    && (visit.visitorId === undefined || (typeof visit.visitorId === "string" && uuidPattern.test(visit.visitorId)))
    && Number.isInteger(visit.step) && visit.step >= 1 && visit.step <= 1_000_000_000
    && channels.includes(visit.channel) && media.includes(visit.medium)
    && ["home", "inventory", "saved", "detail"].includes(visit.entryPage)
    && (visit.entryPage === "detail"
      ? typeof visit.entryListing === "string" && listingIdPattern.test(visit.entryListing)
      : visit.entryListing === undefined)
    && (visit.campaign === undefined || (typeof visit.campaign === "string" && /^bcar-[a-z][a-z0-9_-]{0,23}$/.test(visit.campaign) && !/\d{5}/.test(visit.campaign)));
}

export function saveVisit(db: D1Database, visit: Visit, now: number) {
  return db.prepare(`INSERT INTO visits (id, channel, medium, campaign, entry_page, entry_listing, created_at, visitor_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
    .bind(visit.id, visit.channel, visit.medium, visit.campaign ?? null, visit.entryPage, visit.entryListing ?? null, now, visit.visitorId ?? null);
}

// Attribution is optional. Invalid telemetry must never prevent a valid inquiry.
export function consultationVisit(request: Request): Visit | undefined {
  const header = request.headers.get("X-Geo-Visit");
  if (!header || header.length > 400) return;
  try {
    const value: unknown = JSON.parse(header);
    if (isVisit(value)) return value;
  } catch { /* Ignore malformed analytics metadata. */ }
}
