import { directFields } from "./direct-visit.ts";
import { agentReport } from "./agents.ts";
import type { Env } from "./http.ts";
import { error, json } from "./http.ts";
import { channels, validCampaign, validHost, validTag } from "./visits.ts";

// Keep browser visits from AI links distinct from server-side agent requests.
const kind = `CASE
  WHEN v.medium = 'app' THEN 'app'
  WHEN v.medium = 'ai' OR v.channel IN ('chatgpt','gemini','claude','copilot','perplexity','grok','deepseek',
    'clovax','notebooklm','wrtn','mistral','poe','you','genspark','felo','meta_ai','kimi','qwen') THEN 'ai'
  WHEN v.channel = 'direct' THEN 'direct'
  WHEN v.medium IN ('cpc','display') THEN 'ads'
  ELSE v.medium END`;
const source = `COALESCE(v.source_tag, CASE WHEN v.signal = 'referral' THEN v.referrer_host END, v.channel)`;
const kinds = ["search", "social", "referral", "ads", "email", "qr", "campaign", "ai", "app", "direct", "unknown"];
const groups = {
  source: "sourceKey, channel, kind",
  type: "kind",
  entry: "entryPage",
  campaign: "campaign",
};

// Aggregate once per visit before counting conversions. Multiple inquiries in one
// visit increase receipt count, but never raise a conversion rate above 100%.
const measures = `COUNT(*) AS visits, COUNT(DISTINCT visitor) AS visitors,
  COALESCE(SUM(views), 0) AS views, COALESCE(SUM(opens), 0) AS opens,
  COALESCE(SUM(receipts), 0) AS receipts, COALESCE(SUM(receipts > 0), 0) AS converted,
  COALESCE(SUM(kind = 'ai'), 0) AS aiVisits`;

export function topSources(db: D1Database, since: number, until: number,
  report: "report_events" | "staff_report_events" = "report_events") {
  return db.prepare(`SELECT ${source} AS sourceKey, v.channel, CASE WHEN v.medium = 'app' THEN 'app' END AS kind,
      COUNT(DISTINCT e.visit_id) AS visits
    FROM ${report} e JOIN visits v ON v.id = e.visit_id WHERE e.received_at >= ? AND e.received_at < ?
    GROUP BY sourceKey, v.channel, kind ORDER BY visits DESC, sourceKey, v.channel, kind LIMIT 5`).bind(since, until);
}

export async function acquisitionReport(env: Env, query: URLSearchParams, since: number, until: number,
  report: "report_events" | "staff_report_events" = "report_events") {
  const db = env.GEO_DB!;
  const visitsOnly = query.get("scope") === "visits";
  const suspected = query.get("suspected");
  if (suspected !== null && suspected !== "1") return error(400, "invalid_filter");
  const group = query.get("group") ?? "source";
  const page = Number(query.get("page") ?? "0");
  const filter = query.get("kind");
  const entry = query.get("entry");
  const key = query.get("source");
  const channel = query.get("channel");
  const campaign = query.get("campaign");
  if ((group !== "paths" && !Object.hasOwn(groups, group)) || !Number.isSafeInteger(page) || page < 0 || page > 100000 ||
      (filter !== null && !kinds.includes(filter)) ||
      (channel !== null && !channels.includes(channel)) ||
      (entry !== null && !["home","inventory","saved","detail"].includes(entry)) ||
      (key !== null && !validHost(key) && !validTag(key)) ||
      (campaign !== null && campaign !== "-" && !validCampaign(campaign))) return error(400, "invalid_filter");

  const where = [suspected ? "directBotHint IS NOT NULL" : "1 = 1"];
  const params: (number|string)[] = [since, until];
  for (const [column, value] of [["kind", filter], ["entryPage", entry], ["sourceKey", key],
    ["channel", channel], ["COALESCE(campaign, '-')", campaign]]) {
    if (value === null) continue;
    where.push(column + " = ?");
    params.push(value);
  }

  // The same provider can appear under several domains, tags and media. Keep
  // those raw clues on paths, but count distinct visitors once per provider.
  const provider = visitsOnly
    ? `CASE WHEN v.channel IN ('external','other') THEN ${source} ELSE v.channel END`
    : source;
  const base = `WITH sessions AS (
    SELECT visit_id, MAX(received_at) AS lastAt,
      SUM(name IN ('page_view','listing_view')) AS views,
      SUM(name = 'consultation_open') AS opens, SUM(name = 'consultation_received') AS receipts
    FROM ${report} WHERE received_at >= ? AND received_at < ? AND visit_id IS NOT NULL GROUP BY visit_id
  ), attributed AS (
    SELECT v.id AS visitId, COALESCE(v.visitor_id, v.id) AS visitor, v.created_at AS startedAt,
      v.entry_page AS entryPage, v.entry_listing AS entryListing, v.channel, v.medium, v.campaign,
      v.referrer_host AS referrerHost, v.source_tag AS sourceTag, v.medium_tag AS mediumTag, v.signal, ${directFields},
      ${provider} AS sourceKey, ${kind} AS kind, s.lastAt, s.views, s.opens, s.receipts
    FROM sessions s JOIN visits v ON v.id = s.visit_id
  ), selected AS (SELECT * FROM attributed WHERE ${where.join(" AND ")})`;
  const size = 25;
  const fields = visitsOnly && group === "source" ? "sourceKey, channel" : groups[group as keyof typeof groups];
  const rows = group === "paths"
    ? `SELECT visitId, startedAt, entryPage, entryListing, channel, medium, campaign, referrerHost, sourceTag,
        mediumTag, signal, sourceKey, kind, views, receipts,
        directCountry, directDevice, directBrowser, directApp, directQueryKeys, directBotHint FROM selected ORDER BY lastAt DESC, visitId`
    : `SELECT ${fields}, ${measures} FROM selected GROUP BY ${fields} ORDER BY visits DESC, ${fields}`;
  // Even an unrecognized device has the literal "unknown" on new direct visits.
  // A null device means there was no context to assess, including older visits.
  const clues = visitsOnly ? `, COUNT(directBotHint) AS suspectedVisits, COUNT(directDevice) AS visitsWithClues,
    COUNT(CASE WHEN channel = 'direct' AND directDevice IS NULL THEN 1 END) AS missingClues` : "";
  const [totals, result, chart] = await db.batch<Record<string, unknown>>([
    db.prepare(`${base} SELECT ${measures}${clues}, MAX(lastAt) AS lastReceivedAt FROM selected`).bind(...params),
    db.prepare(`${base} ${rows} LIMIT ? OFFSET ?`).bind(...params, size + 1, size * page),
    ...(visitsOnly && (group !== "source" || page > 0) ? [
      db.prepare(`${base} SELECT sourceKey, channel, COUNT(*) AS visits FROM selected
        GROUP BY sourceKey, channel ORDER BY visits DESC, sourceKey, channel LIMIT 5`).bind(...params),
    ] : []),
  ]);
  const items = result.results.slice(0, size);
  if (group === "paths" && items.length) {
    // Only load the first pages of the displayed visits. Use the browser's
    // sequence, not network arrival order, and keep the true entry across midnight.
    const ids = items.map(row => row.visitId);
    const views = await db.prepare(`SELECT visit_id AS visitId, page, listing_id AS listingId, received_at AS receivedAt FROM (
      SELECT visit_id, page, listing_id, received_at, ROW_NUMBER() OVER (PARTITION BY visit_id ORDER BY step, id) AS n
      FROM ${report} WHERE visit_id IN (${ids.map(() => "?").join(",")})
        AND name IN ('page_view','listing_view') AND step > 1 AND received_at < ?
      ) WHERE n <= 5 ORDER BY visit_id, n`).bind(...ids, until).all();
    for (const item of items) {
      item.nextPages = views.results.filter(view => view.visitId === item.visitId)
        .map(({page, listingId, receivedAt}) => ({page, listingId, receivedAt}));
    }
  }
  const data = {since, until, group, page, hasMore: result.results.length > size, totals: totals.results[0], rows: items};
  if (visitsOnly) return json({...data, topSources: chart?.results ?? items.slice(0, 5)});
  const { agents, crawlerUnavailable } = await agentReport(env, since, until, report);
  return json({...data, agents, crawlerUnavailable});
}
