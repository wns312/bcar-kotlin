import { error, isAdminOrigin } from "../../../src/http.ts";
import type { Env } from "../../../src/http.ts";
import { listingHistory } from "../../../src/listing-history.ts";

export const onRequest: PagesFunction<Env, string, { actor: string }> = async ({ request, env, data }) => {
  if (!data.actor || !env.GEO_PUBLIC_BUCKET || env.GEO_PUBLIC_LIVE !== "true" || !isAdminOrigin(request, env)) {
    return error(404, "not_found");
  }
  if (request.method !== "GET") return error(405, "method_not_allowed");
  return listingHistory(request, env.GEO_PUBLIC_BUCKET);
};
