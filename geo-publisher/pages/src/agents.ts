import { themePath } from "./themes.ts";
import type { Env } from "./http.ts";

// These are self-reported product tokens, not authenticated identities.
const products = [
  "ChatGPT-User", "ChatGPT-Agent", "GPTBot", "OAI-SearchBot", "Perplexity-User", "PerplexityBot",
  "Claude-User", "Claude-SearchBot", "ClaudeBot", "Gemini-Deep-Research", "Gemini",
  "Google-CloudVertexBot", "GoogleOther", "Googlebot", "Bingbot", "Yeti",
  "Pickle-User", "PickleBot", "facebookexternalhit", "meta-externalagent", "Applebot", "Bytespider",
];
const known = new Map(products.map(product => [product.toLowerCase(), product]));
const productToken = new RegExp("\\b(" + products.join("|") + ")\\b", "i");

// https://developers.openai.com/commerce/agent-access
// Cloud browsers can use a regular browser UA. The header fallback is a
// self-declared analytics hint only. It never grants access or verifies a signature.
const chatGptDetectionId = 129220581;

export function agentName(request: Request): string | undefined {
  // Empty edge metadata may be an object even though Workers types specify an array.
  const ids = (request.cf as IncomingRequestCfProperties | undefined)?.botManagement?.detectionIds;
  if (Array.isArray(ids) && ids.includes(chatGptDetectionId)) return "ChatGPT-Agent";
  const ua = request.headers.get("User-Agent") ?? "";
  const token = productToken.exec(ua)?.[1];
  if (token) return known.get(token.toLowerCase());
  if (request.headers.get("Signature-Agent") === '"https://chatgpt.com"' &&
      request.headers.get("Signature-Input") && request.headers.get("Signature")) return "ChatGPT-Agent";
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
