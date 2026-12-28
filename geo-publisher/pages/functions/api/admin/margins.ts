import { error, isAdminOrigin, json } from "../../../src/http.ts";
import type { Env } from "../../../src/http.ts";
import { defaults, loadMargins, saveMargins } from "../../../src/margins.ts";

export const onRequest: PagesFunction<Env, string, { actor: string }> = async ({ request, env, data }) => {
  if (!env.GEO_PUBLIC_BUCKET || !isAdminOrigin(request, env)) return error(404, "not_found");
  if (request.method === "GET") return json({ ...await loadMargins(env.GEO_PUBLIC_BUCKET), defaults });
  if (request.method === "POST") return saveMargins(request, env.GEO_PUBLIC_BUCKET, data.actor);
  return error(405, "method_not_allowed");
};
