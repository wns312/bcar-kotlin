import { error, isAdminOrigin, json, readJson, uuidPattern } from "../../../src/http.ts";
import type { Env } from "../../../src/http.ts";

// Both routes require a verified administrator before touching the exclusion list.
export const onRequest: PagesFunction<Env, string, { actor: string }> = async ({ request, env, data }) => {
  if (!data.actor || !env.GEO_PUBLIC_BUCKET || !isAdminOrigin(request, env) || env.GEO_PUBLIC_LIVE !== "true") {
    return error(404, "not_found");
  }
  if (request.method !== "POST") return error(405, "method_not_allowed");
  const body = await readJson(request, 128);
  if (Object.keys(body).length !== 1 || typeof body.visitorId !== "string" || !uuidPattern.test(body.visitorId)) {
    return error(400, "invalid_browser");
  }
  await env.GEO_DB!.prepare(`INSERT INTO analytics_admin_browsers(visitor_id,marked_at)
    VALUES(?,?) ON CONFLICT(visitor_id) DO NOTHING`).bind(body.visitorId, Date.now()).run();
  return json({ excluded: true });
};
