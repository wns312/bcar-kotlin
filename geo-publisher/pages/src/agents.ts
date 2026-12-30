import { themePath } from "./themes.ts";
import type { Env } from "./http.ts";

// These are self-reported product tokens, not authenticated identities.
export const chatGptAgents: readonly string[] = ["ChatGPT-User", "ChatGPT-Agent"];
const products = [
  ...chatGptAgents, "GPTBot", "OAI-SearchBot", "Perplexity-User", "PerplexityBot",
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

// Keep user-directed AI reads on the same path as the historical detail log.
const directed = new Set([...chatGptAgents, "Claude-User", "Perplexity-User",
  "Pickle-User", "MistralAI-User", "DuckAssistBot", "meta-externalfetcher", "Gemini-Deep-Research"]);

// These groups partition the same requests. ChatGPT reads never add to the total twice.
export function requestCategory(agent: string) {
  if (chatGptAgents.includes(agent)) return "chatgpt";
  return directed.has(agent) ? "other_ai" : "automated";
}

export function crawlerLog(env: Env) {
  return env.GEO_CRAWLERS?.getByName("public-v1");
}

async function recordCrawler(env: Env, agent: string, page: string, listing: string | null) {
  // Analytics Engine can sample. The private archive provides exact counts and
  // cursors, independently of SQL API credentials and sampling rates.
  try {
    env.GEO_CRAWLER_ANALYTICS?.writeDataPoint({
      indexes: [agent], blobs: [agent, page, listing ?? ""], doubles: [1],
    });
  } catch { console.error("GEO crawler analytics failed"); }
  await crawlerLog(env)!.record(agent, page, listing);
}

// Only successful public document GETs reach this hook. Never log query strings or raw user agents.
export function recordAgent(request: Request, env: Env, path: string): Promise<unknown> | undefined {
  if (env.GEO_EVENTS_ENABLED !== "true" || !env.GEO_DB || request.method !== "GET") return;
  const match = /^\/(?:cars\/(?:([a-z][a-z0-9]{5,23})\/)?)?(?:index\.html)?$/.exec(path);
  if (!match && !themePath.test(path)) return;
  const agent = agentName(request);
  if (!agent) return;
  const page = match?.[1] ? "detail" : path.startsWith("/cars/") ? "inventory" : "home";
  if (env.GEO_CRAWLERS && !directed.has(agent)) {
    return recordCrawler(env, agent, page, match?.[1] ?? null);
  }
  return env.GEO_DB.prepare(`INSERT INTO events
    (source, event_id, schema_version, name, page, listing_id, received_at, detail)
    VALUES ('agent', ?, 2, 'agent_view', ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), page, match?.[1] ?? null, Date.now(), agent).run();
}

type AgentCount = { agent: string; count: number; listings: number };

export async function agentReport(env: Env, since: number, until: number,
  report: "report_events" | "staff_report_events" = "report_events") {
  const [legacy, crawlers] = await Promise.all([
    env.GEO_DB!.prepare(`SELECT detail AS agent, COUNT(*) AS count, SUM(page = 'detail') AS listings
      FROM ${report} WHERE source = 'agent' AND received_at >= ? AND received_at < ?
      GROUP BY detail`).bind(since, until).all<AgentCount>(),
    crawlerLog(env)?.report(since, until).catch(() => {
      console.error("GEO crawler summary unavailable");
      return null;
    }),
  ]);
  const combined = new Map(legacy.results.map(row => [row.agent, row]));
  let added = 0;
  for (const row of crawlers?.agents ?? []) {
    added += row.count;
    const total = combined.get(row.agent);
    if (total) { total.count += row.count; total.listings += row.listings; }
    else combined.set(row.agent, row);
  }
  const agents = [...combined.values()].sort((a, b) => b.count - a.count || (a.agent < b.agent ? -1 : 1));
  return { agents, added, crawlerUnavailable: crawlers === null, latest: crawlers?.latest ?? 0 };
}
