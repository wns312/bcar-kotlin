import { directFields } from "./direct-visit.ts";
import { themeSlugs } from "./themes.ts";
import { acquisitionReport, topSources } from "./acquisition.ts";
import { agentName, agentNames, agentReport, chatGptAgents, crawlerLog, requestCategory } from "./agents.ts";
import { error, isCustomerOrigin, json, listingIdPattern, readJson, uuidPattern } from "./http.ts";
import type { Env } from "./http.ts";
import { channels, isVisit, saveVisit } from "./visits.ts";

const inventory = ["inventory", "saved"];
const publicPages = ["home", ...inventory, "detail"];
const pageEvents: Record<string, string[]> = {
  page_view: ["home", ...inventory],
  listing_view: ["detail"],
  listing_click: ["home", ...inventory],
  navigation: publicPages,
  favorite_add: publicPages,
  favorite_remove: publicPages,
  search_submit: inventory,
  filter_change: inventory,
  filter_reset: inventory,
  sort_change: inventory,
  gallery_open: ["detail"],
  gallery_close: ["detail"],
  photo_change: ["detail"],
  inspection_view: ["detail"],
  inspection_open: ["detail"],
  consultation_open: publicPages,
  consultation_select: publicPages,
  consultation_close: publicPages,
  consultation_submit: publicPages,
  consultation_failed: publicPages,
};
const details: Record<string, string[]> = {
  navigation: ["home", "inventory", "saved", ...themeSlugs.flatMap(slug =>
    ["theme_seen:" + slug, "theme_click:" + slug, "pick_seen:" + slug])],
  listing_click: ["card", "feature", ...themeSlugs.map(slug => "pick:" + slug)],
  consultation_open: ["header", "hero", "summary", "dock"],
  filter_change: ["all", "sedan", "suv", "compact", "electric", "7", "9", "11", "truck", "special", "gasoline",
    "diesel", "hybrid", "lpg", "hydrogen", "low-km", "no-van", "budget", "km", "year"],
  sort_change: ["price", "km", "recent", "best", "newest"],
  search_submit: ["none", "few", "many"],
  consultation_failed: ["unavailable", "unconfirmed"],
};
const listingEvents = ["listing_click", "favorite_add", "favorite_remove", "consultation_select", "consultation_submit", "consultation_failed"];
const legacyEvents = ["page_view", "listing_view", "search_submit", "gallery_open", "inspection_view", "consultation_open", "consultation_submit"];

export async function recordEvent(request: Request, env: Env): Promise<Response> {
  if (env.GEO_EVENTS_ENABLED !== "true" || !env.GEO_DB || !isCustomerOrigin(request, env)) return error(404, "events_disabled");
  const fields = await readJson(request, 1024);
  const { id, name, page, listingId, version, visit, detail, actionCount, lastPhoto } = fields;
  if (Object.keys(fields).some(field => !["id", "name", "page", "listingId", "version", "visit", "detail", "actionCount", "lastPhoto"].includes(field)) ||
      typeof id !== "string" || !uuidPattern.test(id) ||
      typeof name !== "string" || !Object.hasOwn(pageEvents, name) ||
      typeof page !== "string" || !pageEvents[name].includes(page) ||
      (actionCount !== undefined && (version !== 2 || (name !== "photo_change" && name !== "filter_change") ||
        typeof actionCount !== "number" || !Number.isInteger(actionCount) || actionCount < 1 || actionCount > 50)) ||
      (lastPhoto !== undefined && (version !== 2 || name !== "photo_change" || typeof lastPhoto !== "number" ||
        !Number.isInteger(lastPhoto) || lastPhoto < 1 || lastPhoto > 9999)) ||
      (visit !== undefined && !isVisit(visit)) ||
      (version === 1
        ? visit !== undefined || detail !== undefined || page === "saved" || !legacyEvents.includes(name)
        : version !== 2 || visit === undefined) ||
      (detail !== undefined && (typeof detail !== "string" || !details[name]?.includes(detail))) ||
      (page === "detail" || listingEvents.includes(name)
        ? typeof listingId !== "string" || !listingIdPattern.test(listingId)
        : listingId !== undefined)) {
    return error(400, "invalid_event");
  }
  // Script-capable crawlers have already been counted by the document handler.
  if (env.GEO_PUBLIC_BUCKET && agentName(request)) return json({ accepted: true }, 202);
  const db = env.GEO_DB;
  const now = Date.now();
  const insert = db.prepare(`INSERT INTO events (source, event_id, schema_version, name, page, listing_id, received_at, visit_id, detail, step, action_count, last_photo)
    VALUES ('browser', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(source, event_id) DO NOTHING`)
    .bind(id, version, name, page, listingId ?? null, now, visit?.id ?? null, detail ?? null, visit?.step ?? null, actionCount ?? 1, lastPhoto ?? null);
  if (visit) await db.batch([saveVisit(db, visit, now, request), insert]);
  else await insert.run();
  return json({ accepted: true }, 202);
}

const day = 24 * 60 * 60 * 1000;
const kstOffset = 9 * 60 * 60 * 1000;

function parseDay(value: string | null) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const time = Date.parse(value + "T00:00:00Z");
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value) ? time - kstOffset : NaN;
}

export async function reportEvents(request: Request, env: Env, staff = false): Promise<Response> {
  const db = env.GEO_DB!;
  const query = new URL(request.url).searchParams;
  const report = staff ? "staff_report_events" : "report_events";
  const period = query.get("days") ?? "7";
  const listing = query.get("listing");
  if (!["1", "3", "5", "7", "30"].includes(period) || (listing !== null && !listingIdPattern.test(listing))) {
    return error(400, "invalid_filter");
  }
  const tomorrow = Math.floor((Date.now() + kstOffset) / day) * day - kstOffset + day;
  const custom = query.has("from") || query.has("to");
  const until = custom ? parseDay(query.get("to")) + day : tomorrow;
  const since = custom ? parseDay(query.get("from")) : until - Number(period) * day;
  if ((custom && query.has("days")) || !(since >= 0 && since < until && until <= tomorrow)) {
    return error(400, "invalid_filter");
  }
  const bounds = [since, until];
  const visitsOnly = query.get("scope") === "visits";
  if (query.has("scope") && !visitsOnly) return error(400, "invalid_filter");
  if (query.get("view") === "agents") {
    if ([...query.keys()].some(key => !["view", "days", "from", "to"].includes(key))) {
      return error(400, "invalid_filter");
    }
    const { agents, crawlerUnavailable } = await agentReport(env, since, until, report);
    return json({ since, until, crawlerUnavailable,
      agents: agents.map(row => ({ ...row, category: requestCategory(row.agent) })) });
  }
  if (query.get("view") === "log" || query.get("view") === "visitors") return activityLog(env, query, bounds, listing, staff);
  if (query.get("view") === "acquisition") return acquisitionReport(env, query, since, until, report);
  const byListing = listing === null ? "listing_id IS NOT NULL" : "listing_id = ?";
  // Old dashboards still request the combined response during a rolling release.
  const excludeRequests = visitsOnly ? "AND source <> 'agent'" : "";
  const [summary, listings, status, discovery, acquisition, sources] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT name, SUM(action_count) AS count FROM ${report} WHERE received_at >= ? AND received_at < ?
      ${excludeRequests} AND (detail IS NULL OR detail NOT GLOB '*_seen:*') GROUP BY name`).bind(...bounds),
    db.prepare(`WITH top_listings AS (
      SELECT listing_id FROM ${report} WHERE received_at >= ? AND received_at < ? AND source <> 'agent' AND ${byListing}
      GROUP BY listing_id ORDER BY SUM(action_count) DESC, listing_id LIMIT 25
    )
    SELECT listing_id AS listingId, name, SUM(action_count) AS count FROM ${report}
    WHERE received_at >= ? AND received_at < ? AND source <> 'agent' AND listing_id IN (SELECT listing_id FROM top_listings)
    GROUP BY listing_id, name ORDER BY listing_id, name`)
      .bind(...bounds, ...(listing === null ? [] : [listing]), ...bounds),
    db.prepare(`SELECT MAX(received_at) AS lastReceivedAt, COALESCE(SUM(action_count), 0) AS count, COUNT(DISTINCT visit_id) AS visits
      FROM ${report} WHERE received_at >= ? AND received_at < ? ${excludeRequests}`).bind(...bounds),
    // Attribute a receipt only to earlier clicks on that listing in the same visit.
    // Count it once even if the visitor returned to the recommendation several times.
    db.prepare(`WITH actions AS (
      SELECT id, visit_id, step, listing_id, name, detail, substr(detail, instr(detail, ':') + 1) AS theme
      FROM ${report} WHERE received_at >= ? AND received_at < ?
        AND ((name = 'navigation' AND (detail GLOB 'theme_*:*' OR detail GLOB 'pick_seen:*'))
          OR (name = 'listing_click' AND detail GLOB 'pick:*'))
    ), receipts AS (
      SELECT DISTINCT a.theme, r.id FROM actions a JOIN ${report} r
        ON r.visit_id = a.visit_id AND r.listing_id = a.listing_id AND r.step > a.step
      WHERE a.name = 'listing_click' AND r.name = 'consultation_received' AND r.received_at >= ? AND r.received_at < ?
    )
    SELECT a.theme, SUM(detail GLOB 'theme_seen:*') AS impressions, SUM(detail GLOB 'theme_click:*') AS clicks,
      SUM(detail GLOB 'pick_seen:*') AS pickImpressions, SUM(name = 'listing_click') AS pickClicks,
      (SELECT COUNT(*) FROM receipts WHERE theme = a.theme) AS receipts
    FROM actions a GROUP BY a.theme ORDER BY a.theme`).bind(...bounds, ...bounds),
    ...(visitsOnly ? [] : [
      db.prepare(`SELECT v.channel, v.medium, v.campaign, COUNT(DISTINCT e.visit_id) AS visits,
        SUM(e.name IN ('page_view', 'listing_view')) AS views,
        SUM(e.name = 'consultation_open') AS opens, SUM(e.name = 'consultation_received') AS receipts
        FROM ${report} e JOIN visits v ON v.id = e.visit_id
        WHERE e.received_at >= ? AND e.received_at < ?
        GROUP BY v.channel, v.medium, v.campaign ORDER BY visits DESC, v.channel, v.medium, v.campaign LIMIT 50`).bind(...bounds),
      topSources(db, since, until, report),
    ]),
  ]);
  if (visitsOnly) return json({since, until, totals: summary.results, listings: listings.results,
    status: status.results[0], discovery: discovery.results});
  const { agents, added, latest, crawlerUnavailable } = await agentReport(env, since, until, report);
  if (added) {
    const total = summary.results.find(row => row.name === "agent_view");
    if (total) total.count = Number(total.count) + added;
    else summary.results.unshift({ name: "agent_view", count: added });
    const metrics = status.results[0];
    metrics.count = Number(metrics.count) + added;
    metrics.lastReceivedAt = Math.max(Number(metrics.lastReceivedAt), latest);
  }
  return json({
    topSources: sources.results, agents, crawlerUnavailable, since, until, totals: summary.results, listings: listings.results,
    status: status.results[0], acquisition: acquisition.results, discovery: discovery.results,
  });
}

async function activityLog(env: Env, query: URLSearchParams, bounds: number[], listing: string | null, staff: boolean) {
  const classified = staff ? "staff_classified_events" : "classified_events";
  const db = env.GEO_DB!;
  const visit = query.get("visit");
  const visitor = query.get("visitor");
  const grouped = query.get("view") === "visitors";
  // User-directed ChatGPT reads are a subset of agent_view, including historical rows.
  const filter = query.get("name");
  const chatGptReads = filter === "chatgpt_view";
  const agent = filter?.startsWith("agent:") ? filter.slice(6) : null;
  const name = chatGptReads || agent !== null ? "agent_view" : filter;
  const channel = query.get("channel");
  const cursor = query.get("before");
  if ((visitor !== null && !uuidPattern.test(visitor)) || (grouped && (visit || visitor)) ||
      (visit !== null && !uuidPattern.test(visit)) ||
      (agent !== null && !agentNames.has(agent)) ||
      (name !== null && name !== "agent_view" && name !== "consultation_received" && !Object.hasOwn(pageEvents, name)) ||
      (channel !== null && !channels.includes(channel)) ||
      (cursor !== null && !/^\d{1,15}-[1-9]\d{0,14}$/.test(cursor))) {
    return error(400, "invalid_filter");
  }

  const conditions = ["e.received_at >= ?", "e.received_at < ?"];
  const visitsOnly = query.get("scope") === "visits";
  if (visitsOnly && name === "agent_view") return error(400, "invalid_filter");
  if (visitsOnly) conditions.push("e.source <> 'agent'");
  // Raw history is an explicit activity-log option, never an aggregate-report option.
  if (query.get("includeInternal") !== "1") conditions.push("e.is_internal = 0");
  const bindings: (string | number)[] = [...bounds];
  if (chatGptReads) {
    conditions.push(`e.detail IN (${chatGptAgents.map(() => "?").join(",")})`);
    bindings.push(...chatGptAgents);
  }
  for (const [column, value] of [["e.listing_id", listing], ["e.visit_id", visit], ["e.name", name],
    ["e.detail", agent], ["v.channel", channel]]) {
    if (value !== null) {
      conditions.push(column + " = ?");
      bindings.push(value);
    }
  }
  const size = query.get("export") === "1" ? 500 : 30;
  if (grouped) return visitorGroups(db, conditions, bindings, cursor, size, classified);
  if (visitor) {
    conditions.push("COALESCE(v.visitor_id, v.id) = ?");
    bindings.push(visitor);
  }
  // A submit and its server receipt share a step. Network arrival can be reversed.
  const position = visit ? "(2 * e.step + (e.source = 'server'))" : "e.received_at";
  const direction = visit ? "ASC" : "DESC";
  if (cursor) {
    conditions.push(`(${position}, e.id) ${visit ? ">" : "<"} (?, ?)`);
    bindings.push(...cursor.split("-").map(Number));
  }
  let crawlerUnavailable = false;
  let resume: number[] | undefined;
  let hits: { id: number; receivedAt: number; detail: string; page: string; listingId: string | null }[] = [];
  if (!visitsOnly && !visit && !visitor && !channel && !chatGptReads && (!name || name === "agent_view")) {
    try {
      const archive = await crawlerLog(env)?.history(bounds[0], bounds[1], agent, listing,
        cursor?.split("-").map(Number) ?? [], size + 1);
      hits = archive?.hits ?? [];
      if (staff) hits = hits.filter(hit => !hit.listingId || /^v[a-f0-9]{21}$/.test(hit.listingId));
      resume = archive?.resume;
      // Avoid repeatedly reading older D1 rows while paging through a crawler burst.
      if (resume) {
        conditions.push("(e.received_at, e.id) >= (?, ?)");
        bindings.push(...resume);
        bindings[0] = Math.max(bounds[0], resume[0]);
      } else if (hits.length > size) bindings[0] = Math.max(bounds[0], hits[size].receivedAt);
    } catch {
      console.error("GEO crawler log unavailable");
      crawlerUnavailable = true;
    }
  }
  if (!visit && cursor) bindings[1] = Math.min(bounds[1], Number(cursor.split("-")[0]) + 1);
  const { results } = await db.prepare(`SELECT e.id, ${position} AS position, e.received_at AS receivedAt, e.name, e.page, e.is_internal AS internal,
    e.listing_id AS listingId, e.detail, e.action_count AS actionCount, e.last_photo AS lastPhoto, e.visit_id AS visitId, v.channel, v.medium, v.campaign,
    v.source_tag AS sourceTag, v.medium_tag AS mediumTag, v.referrer_host AS referrerHost, v.signal, ${directFields},
    v.entry_page AS entryPage, v.entry_listing AS entryListing
    FROM ${classified} e LEFT JOIN visits v ON v.id = e.visit_id
    WHERE ${conditions.join(" AND ")} ORDER BY position ${direction}, e.id ${direction} LIMIT ?`)
    .bind(...bindings, size + 1).all<{ id: number; position: number }>();
  if (hits.length) {
    results.push(...hits.map(hit => ({
      ...hit, position: hit.receivedAt, name: "agent_view", internal: 0, visitId: null, actionCount: 1, lastPhoto: null,
    })));
    results.sort((a, b) => b.position - a.position || b.id - a.id);
  }
  const events = results.slice(0, size);
  const last = events.at(-1);
  return json({
    ...(crawlerUnavailable ? { crawlerUnavailable } : {}),
    events: events.map(({position, ...item}) => item),
    next: results.length > size && last ? `${last.position}-${last.id}` : resume?.join("-") ?? null,
  });
}

// Choose the latest matching action per browser *before* paginating. A legacy
// visit without a browser ID remains its own group. Bots have no visit.
async function visitorGroups(db: D1Database, conditions: string[], bindings: (string | number)[], cursor: string | null, size: number,
  classified: "classified_events" | "staff_classified_events") {
  if (cursor) bindings.push(...cursor.split("-").map(Number));
  const { results } = await db.prepare(`WITH actions AS (
    SELECT e.id, e.action_count, e.received_at AS receivedAt, e.visit_id AS visitId,
           COALESCE(v.visitor_id, v.id) AS visitorId, v.visitor_id IS NULL AS visitOnly
    FROM ${classified} e JOIN visits v ON e.visit_id = v.id
    WHERE ${conditions.join(" AND ")}
  ), counts AS (
    SELECT visitorId, SUM(action_count) AS actionCount, COUNT(DISTINCT visitId) AS visitCount,
           MAX(receivedAt) AS lastAt
    FROM actions GROUP BY visitorId
  ), latest AS (
    SELECT a.visitorId, a.visitOnly, MAX(a.id) AS lastId, c.lastAt AS receivedAt, c.actionCount, c.visitCount
    FROM counts c JOIN actions a ON a.visitorId = c.visitorId AND a.receivedAt = c.lastAt
    GROUP BY a.visitorId
  )
  SELECT l.*, e.name, e.page, e.is_internal AS internal, e.listing_id AS listingId, v.channel, v.medium, v.campaign,
    v.source_tag AS sourceTag, v.medium_tag AS mediumTag, v.referrer_host AS referrerHost, v.signal, ${directFields}, v.entry_page AS entryPage
  FROM latest l JOIN ${classified} e ON l.lastId = e.id JOIN visits v ON v.id = e.visit_id
  ${cursor ? "WHERE (l.receivedAt, l.lastId) < (?, ?)" : ""}
  ORDER BY l.receivedAt DESC, l.lastId DESC LIMIT ?`)
    .bind(...bindings, size + 1).all<{lastId: number; receivedAt: number}>();
  const visitors = results.slice(0, size);
  const last = visitors.at(-1);
  return json({ visitors, next: last && results.length > size ? `${last.receivedAt}-${last.lastId}` : null });
}
