import { adminOrigin, error, type Env } from "../../../src/http.ts";
import { review } from "../../../src/onboarding/review.ts";
import { onboardingEnabled } from "../../../src/onboarding/shared.ts";
import type { PlatformActor } from "../../../src/platform-admins.ts";

export const onRequest: PagesFunction<Env, string, PlatformActor> = ({ request, env, data }) => {
  if (new URL(request.url).origin !== adminOrigin || !onboardingEnabled(env)) return error(404, "not_found");
  if (!env.GEO_DB) return error(503, "database_unavailable");
  if (!data.platformId || !data.identity) return error(403, "admin_required");
  return review(request, env.GEO_DB, data.platformId, data.identity);
};
