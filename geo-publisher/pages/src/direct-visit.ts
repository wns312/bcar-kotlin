import { inAppSource } from "./in-app.ts";

// Match app.js. Query names can themselves contain private data. Accept only
// known labels and a single placeholder for unrecognized or excess keys.
const queryKeys = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "utm_id",
  "gclid", "gbraid", "wbraid", "dclid", "fbclid", "msclkid", "ttclid", "twclid", "li_fat_id", "sccid", "yclid",
  "n_media", "n_ad", "n_query", "n_keyword", "n_rank", "n_campaign", "n_ad_group", "n_keyword_id", "n_campaign_type",
  "ref", "referrer", "source", "from", "share", "si", "igsh", "igshid", "srsltid", "campaign", "src",
  "origin", "make", "model", "trim", "q", "kind", "fuel", "budget", "km", "year", "sort", "page", "view", "other",
]);

export function validQueryKeys(keys: unknown): keys is string[] {
  return Array.isArray(keys) && keys.length <= 12 && new Set(keys).size === keys.length &&
    keys.every(key => queryKeys.has(key));
}

function device(ua: string) {
  if (/iPad|Tablet|Android(?!.*Mobile)/i.test(ua)) return "tablet";
  if (/Mobile|iPhone|iPod|Windows Phone/i.test(ua)) return "mobile";
  if (/Windows|Macintosh|X11|CrOS|Linux/i.test(ua)) return "desktop";
  return "unknown";
}

function browser(ua: string) {
  if (/\b(?:Edg|EdgA|EdgiOS|Edge)\//i.test(ua)) return "Edge";
  if (/\bSamsungBrowser\//i.test(ua)) return "Samsung Internet";
  if (/\b(?:Firefox|FxiOS)\//i.test(ua)) return "Firefox";
  if (/\b(?:OPR|Opera)\//i.test(ua)) return "Opera";
  if (/\b(?:Chrome|CriOS|HeadlessChrome)\//i.test(ua)) return "Chrome";
  if (/\bSafari\//i.test(ua)) return "Safari";
  return "unknown";
}

function botHint(ua: string, cf: IncomingRequestCfProperties | undefined, webdriver?: boolean) {
  const bot = cf?.botManagement;
  if (bot?.verifiedBot) return "verified";
  if (bot && bot.score >= 1 && bot.score < 30) return "score";
  if (webdriver) return "webdriver";
  if (/\bHeadlessChrome\//i.test(ua)) return "headless";
  // Legacy EdgeHTML stopped at Edge/18, before three-digit Chromium versions.
  if (/\bEdge\/1[2-8]\./i.test(ua) && /\bChrome\/\d{3}\./i.test(ua)) return "ua_conflict";
  return null;
}

export function directContext(request: Request, keys?: string[], webdriver?: boolean) {
  const cf = request.cf as IncomingRequestCfProperties | undefined;
  const country: string | undefined = cf?.country;
  const ua = request.headers.get("User-Agent") ?? "";
  const webview = /; wv\)/i.test(ua) || (/iPhone|iPad|iPod/i.test(ua) && /AppleWebKit/i.test(ua) && !/Safari\//i.test(ua));
  return {
    country: country && /^[A-Z]{2}$/.test(country) && country !== "XX" ? country : null,
    device: device(ua), browser: browser(ua),
    app: inAppSource(request.headers) ?? (webview ? "webview" : null),
    queryKeys: keys?.join(",") ?? null,
    botHint: botHint(ua, cf, webdriver),
  };
}

export const directFields = `v.direct_country AS directCountry, v.direct_device AS directDevice,
  v.direct_browser AS directBrowser, v.direct_app AS directApp,
  v.direct_query_keys AS directQueryKeys, v.direct_bot_hint AS directBotHint`;
