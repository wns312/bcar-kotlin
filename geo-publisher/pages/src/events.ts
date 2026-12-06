import { error, isSiteOrigin, json, listingIdPattern, readJson, uuidPattern } from "./http.ts";
import type { Env } from "./http.ts";

const pageEvents = {
  page_view: ["home", "inventory"],
  listing_view: ["detail"],
  search_submit: ["inventory"],
  gallery_open: ["detail"],
  inspection_view: ["detail"],
  consultation_open: ["home", "inventory", "detail"],
  consultation_submit: ["home", "inventory", "detail"],
} as const;

export async function recordEvent(request: Request, env: Env): Promise<Response> {
  if (env.GEO_EVENTS_ENABLED !== "true" || !env.GEO_DB || !isSiteOrigin(request, env)) return error(404, "events_disabled");
  const fields = await readJson(request, 1024);
  const { id, name, page, listingId, version } = fields;
  if (Object.keys(fields).some(field => !["id", "name", "page", "listingId", "version"].includes(field)) ||
      version !== 1 || typeof id !== "string" || !uuidPattern.test(id) ||
      typeof name !== "string" || !Object.hasOwn(pageEvents, name) || typeof page !== "string") {
    return error(400, "invalid_event");
  }
  const allowedPages: readonly string[] = pageEvents[name as keyof typeof pageEvents];
  const requiresListing = page === "detail" || name === "consultation_submit";
  if (!allowedPages.includes(page) ||
      (requiresListing
        ? typeof listingId !== "string" || !listingIdPattern.test(listingId)
        : listingId !== undefined)) {
    return error(400, "invalid_event");
  }
  await env.GEO_DB.prepare(`INSERT INTO events (source, event_id, schema_version, name, page, listing_id, received_at)
    VALUES ('browser', ?, 1, ?, ?, ?, ?) ON CONFLICT(source, event_id) DO NOTHING`)
    .bind(id, name, page, listingId ?? null, Date.now()).run();
  return json({ accepted: true }, 202);
}

const day = 24 * 60 * 60 * 1000;
const kstOffset = 9 * 60 * 60 * 1000;

export async function reportEvents(request: Request, db: D1Database): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const period = query.get("days") ?? "7";
  const listing = query.get("listing");
  if (!["1", "7", "30"].includes(period) || (listing !== null && !listingIdPattern.test(listing))) {
    return error(400, "invalid_filter");
  }
  const until = Math.floor((Date.now() + kstOffset) / day) * day - kstOffset + day;
  const since = until - Number(period) * day;
  const bounds = [since, until];
  const byListing = listing === null ? "listing_id IS NOT NULL" : "listing_id = ?";
  const [summary, listings, status] = await db.batch([
    db.prepare(`SELECT name, COUNT(*) AS count FROM events WHERE received_at >= ? AND received_at < ? GROUP BY name`).bind(...bounds),
    db.prepare(`WITH top_listings AS (
      SELECT listing_id FROM events WHERE received_at >= ? AND received_at < ? AND ${byListing}
      GROUP BY listing_id ORDER BY COUNT(*) DESC, listing_id LIMIT 25
    )
    SELECT listing_id AS listingId, name, COUNT(*) AS count FROM events
    WHERE received_at >= ? AND received_at < ? AND listing_id IN (SELECT listing_id FROM top_listings)
    GROUP BY listing_id, name ORDER BY listing_id, name`)
      .bind(...bounds, ...(listing === null ? [] : [listing]), ...bounds),
    db.prepare(`SELECT MAX(received_at) AS lastReceivedAt, COUNT(*) AS count FROM events
      WHERE received_at >= ? AND received_at < ?`).bind(...bounds),
  ]);
  return json({ since, until, totals: summary.results, listings: listings.results, status: status.results[0] });
}
