import { publicationStatus, reviewCandidates, saveApprovals } from "../../../src/approvals.ts";
import { error, isAdminOrigin } from "../../../src/http.ts";
import type { Env } from "../../../src/http.ts";

export const onRequest: PagesFunction<Env, string, { actor: string }> = ({ request, env, data }) => {
  if (!env.GEO_PUBLIC_BUCKET || !isAdminOrigin(request, env)) return error(404, "not_found");
  if (request.method === "GET") {
    if (new URL(request.url).searchParams.has("status")) return publicationStatus(env.GEO_PUBLIC_BUCKET);
    return reviewCandidates(request, env.GEO_PUBLIC_BUCKET);
  }
  if (request.method === "POST") return saveApprovals(request, env.GEO_PUBLIC_BUCKET, data.actor);
  return error(405, "method_not_allowed");
};
