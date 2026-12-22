import { themePath } from "./themes.ts";
import type { Env } from "./http.ts";

// These are self-reported product tokens, not authenticated identities.
const products = [
  "ChatGPT-User", "ChatGPT-Agent", "GPTBot", "OAI-SearchBot", "Perplexity-User", "PerplexityBot",
  "Claude-User", "Claude-SearchBot", "ClaudeBot", "Gemini-Deep-Research", "Gemini",
  "Google-CloudVertexBot", "GoogleOther", "Googlebot", "Bingbot", "Yeti",
  "Pickle-User", "PickleBot", "facebookexternalhit", "meta-externalagent", "Applebot", "Bytespider",
  "CCBot", "meta-externalfetcher", "FacebookBot", "Amazonbot", "DuckAssistBot", "MistralAI-User",
  "YandexBot", "Baiduspider", "Daumoa", "DuckDuckBot", "PetalBot", "HuaweiCrawler", "Google-InspectionTool",
  "Epochal-Search", "360Spider",
  "SERankingBacklinksBot", "FossickBot", "KeywordResearchBot", "WebTunerBot", "hexidebot", "GeniusDataBot",
  "AhrefsBot", "SemrushBot", "MJ12bot", "DotBot", "DataForSeoBot", "BLEXBot",
  "kakaotalk-scrap", "Facebot", "Twitterbot", "Discordbot", "TelegramBot", "LinkedInBot",
  "Slackbot-LinkExpanding", "Slack-ImgProxy", "Pinterestbot", "SkypeUriPreview",
];
const known = new Map(products.map(product => [product.toLowerCase(), product]));
const clients = ["curl", "wget", "python-requests", "python-httpx", "go-http-client", "axios"];
export const agentNames = new Set([...products, ...clients, "HeadlessChrome", "other-bot"]);
const productToken = new RegExp("\\b(" + products.join("|") + ")\\b", "i");

// https://developers.openai.com/commerce/agent-access
// Cloud browsers can use a regular browser UA. The header fallback is a
// self-declared analytics hint only. It never grants access or verifies a signature.
// Optional edge metadata. https://developers.cloudflare.com/ai-crawl-control/reference/bots/
const detections = new Map<number, string>([
  [129220581, "ChatGPT-Agent"], [132995013, "ChatGPT-User"], [33563857, "ChatGPT-User"],
  [123815556, "GPTBot"], [33563875, "GPTBot"], [126255384, "OAI-SearchBot"], [33563986, "OAI-SearchBot"],
  [33564303, "Claude-User"], [33564301, "Claude-SearchBot"], [33563859, "ClaudeBot"],
  [33564371, "Perplexity-User"], [33563889, "PerplexityBot"],
  [132272919, "meta-externalfetcher"], [33563980, "meta-externalfetcher"],
  [124581738, "meta-externalagent"], [33563982, "meta-externalagent"], [33563972, "FacebookBot"],
  [128950951, "MistralAI-User"], [33564323, "MistralAI-User"], [33563853, "Bytespider"],
  [126666910, "DuckAssistBot"], [33564037, "DuckAssistBot"], [118601807, "Amazonbot"], [33563839, "Amazonbot"],
  [120623194, "Googlebot"], [33554459, "Googlebot"], [133730073, "Google-CloudVertexBot"],
  [33564321, "Google-CloudVertexBot"], [117479730, "Bingbot"], [33554461, "Bingbot"],
  [120424214, "Applebot"], [33563845, "Applebot"], [133621792, "CCBot"], [33563855, "CCBot"],
]);

export function agentName(request: Request): string | undefined {
  // Empty edge metadata may be an object even though Workers types specify an array.
  const ids = (request.cf as IncomingRequestCfProperties | undefined)?.botManagement?.detectionIds;
  if (Array.isArray(ids)) {
    for (const id of ids) {
      const agent = detections.get(id);
      if (agent) return agent;
    }
  }
  const ua = request.headers.get("User-Agent") ?? "";
  const token = productToken.exec(ua)?.[1];
  if (token) return known.get(token.toLowerCase());
  if (request.headers.get("Signature-Agent") === '"https://chatgpt.com"' &&
      request.headers.get("Signature-Input") && request.headers.get("Signature")) return "ChatGPT-Agent";
  // A tool identifies the client, not the service or person operating it.
  if (/\bHeadlessChrome\//i.test(ua)) return "HeadlessChrome";
  const tool = ua.split("/", 1)[0].toLowerCase();
  if (clients.includes(tool)) return tool;
  if (/bot\b|crawler|spider|slurp/i.test(ua)) return "other-bot";
}

// Only successful public document GETs reach this hook. Never log query strings or raw user agents.
export function recordAgent(request: Request, env: Env, path: string): Promise<unknown> | undefined {
  if (env.GEO_EVENTS_ENABLED !== "true" || !env.GEO_DB || request.method !== "GET") return;
  const match = /^\/(?:cars\/(?:([a-z][a-z0-9]{5,23})\/)?)?(?:index\.html)?$/.exec(path);
  if (!match && !themePath.test(path)) return;
  const agent = agentName(request);
  if (!agent) return;
  const page = match?.[1] ? "detail" : path.startsWith("/cars/") ? "inventory" : "home";
  return env.GEO_DB.prepare(`INSERT INTO events
    (source, event_id, schema_version, name, page, listing_id, received_at, detail)
    VALUES ('agent', ?, 2, 'agent_view', ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), page, match?.[1] ?? null, Date.now(), agent).run();
}
