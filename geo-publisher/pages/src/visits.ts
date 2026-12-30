import { listingIdPattern, uuidPattern } from "./http.ts";
import { directContext, validQueryKeys } from "./direct-visit.ts";
import { appChannels } from "./in-app.ts";

export const channels = [
  "naver_blog", "naver_cafe", "naver_post", "naver_map", "naver_place", "naver_kin", "daum_cafe", "kakaotalk",
  "kakaostory", "tistory", "brunch", "daangn", "bobaedream", "encar", "kbchachacha", "kcar", "heydealer",
  "danawa_auto", "thebestcar", "kyocharo", "clien", "fmkorea", "dcinside", "ppomppu", "clovax", "notebooklm",
  "wrtn", "mistral", "poe", "you", "genspark", "felo", "meta_ai", "kimi", "qwen", "openai", "anthropic", "brave",
  "yandex", "baidu", "ecosia", "meta", "line", "telegram", "whatsapp", "pinterest", "discord", "slack", "wechat",
  "snapchat",
  "direct", "naver", "google", "daum", "bing", "kakao", "instagram", "facebook", "youtube",
  "x", "threads", "linkedin", "tiktok", "reddit", "band", "duckduckgo", "yahoo", "nate", "zum",
  "chatgpt", "perplexity", "gemini", "claude", "copilot", "grok", "deepseek", "pickle", "external", "other",
];
const media = ["unknown", "app", "search", "social", "referral", "ai", "cpc", "display", "email", "qr", "campaign"];

// Accept only compact campaign labels or a public DNS host, never a referring URL.
export function validHost(value: unknown): value is string {
  return typeof value === "string" && value.length <= 96 && !/\d{5}/.test(value)
    && !/(?:^|\.)(?:local|localhost|internal|lan|cloudflareaccess\.com)$/.test(value)
    && /^(?:[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\.)+[a-z]{2,24}$/.test(value);
}

export function validTag(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(value) && !/\d{5}/.test(value);
}

export function validCampaign(value: unknown): value is string {
  return typeof value === "string" && /^bcar-[a-z][a-z0-9_-]{0,23}$/.test(value) && !/\d{5}/.test(value);
}

interface Visit {
  id: string;
  step: number;
  visitorId?: string;
  channel: string;
  medium: string;
  entryPage: string;
  entryListing?: string;
  campaign?: string;
  sourceTag?: string;
  mediumTag?: string;
  referrerHost?: string;
  signal?: string;
  queryKeys?: string[];
  webdriver?: true;
}

export function isVisit(value: unknown): value is Visit {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const visit = value as Visit;
  return Object.keys(visit).every(key => ["id", "visitorId", "step", "channel", "medium", "entryPage", "entryListing", "campaign",
    "sourceTag", "mediumTag", "referrerHost", "signal", "queryKeys", "webdriver"].includes(key))
    && ((visit.queryKeys === undefined && visit.webdriver === undefined) ||
      (visit.channel === "direct" && visit.medium === "unknown" &&
        validQueryKeys(visit.queryKeys) && (visit.webdriver === undefined || visit.webdriver === true)))
    && typeof visit.id === "string" && uuidPattern.test(visit.id)
    && (visit.visitorId === undefined || (typeof visit.visitorId === "string" && uuidPattern.test(visit.visitorId)))
    && Number.isInteger(visit.step) && visit.step >= 1 && visit.step <= 1_000_000_000
    && channels.includes(visit.channel) && media.includes(visit.medium)
    && (visit.medium !== "app" || (appChannels.has(visit.channel) && visit.signal === undefined &&
      visit.referrerHost === undefined && visit.sourceTag === undefined && visit.mediumTag === undefined && visit.campaign === undefined))
    && ["home", "inventory", "saved", "detail"].includes(visit.entryPage)
    && (visit.entryPage === "detail"
      ? typeof visit.entryListing === "string" && listingIdPattern.test(visit.entryListing)
      : visit.entryListing === undefined)
    && (visit.campaign === undefined || validCampaign(visit.campaign))
    && (visit.sourceTag === undefined || validTag(visit.sourceTag) || validHost(visit.sourceTag))
    && (visit.mediumTag === undefined || validTag(visit.mediumTag))
    && (visit.referrerHost === undefined || validHost(visit.referrerHost))
    && (visit.signal === undefined || ["utm", "ad", "referral", "direct"].includes(visit.signal));
}

export function saveVisit(db: D1Database, visit: Visit, now: number, request: Request) {
  const context = visit.channel === "direct" && visit.medium === "unknown"
    ? directContext(request, visit.queryKeys, visit.webdriver) : null;
  return db.prepare(`INSERT INTO visits (id, channel, medium, campaign, entry_page, entry_listing, created_at, visitor_id,
    source_tag, medium_tag, referrer_host, signal,
    direct_country, direct_device, direct_browser, direct_app, direct_query_keys, direct_bot_hint)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
    .bind(visit.id, visit.channel, visit.medium, visit.campaign ?? null, visit.entryPage, visit.entryListing ?? null,
      now, visit.visitorId ?? null, visit.sourceTag ?? null, visit.mediumTag ?? null, visit.referrerHost ?? null, visit.signal ?? null,
      context?.country ?? null, context?.device ?? null, context?.browser ?? null, context?.app ?? null,
      context?.queryKeys ?? null, context?.botHint ?? null);
}

// Attribution is optional. Invalid telemetry must never prevent a valid inquiry.
export function consultationVisit(request: Request): Visit | undefined {
  const header = request.headers.get("X-Geo-Visit");
  if (!header || header.length > 640) return;
  try {
    const value: unknown = JSON.parse(header);
    if (isVisit(value)) return value;
  } catch { /* Ignore malformed analytics metadata. */ }
}
