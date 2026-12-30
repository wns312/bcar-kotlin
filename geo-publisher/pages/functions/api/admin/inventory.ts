import { adminOrigin, customerMode, error, type Env } from "../../../src/http.ts";
import { handleInventory } from "../../../src/inventory/api.ts";
import type { PlatformActor } from "../../../src/platform-admins.ts";

// The parent middleware verifies the Access token and the current platform grant.
export const onRequest: PagesFunction<Env, string, PlatformActor> = ({ request, env, data }) => {
  if (new URL(request.url).origin !== adminOrigin || customerMode(env) !== "live" ||
      env.GEO_PLATFORM_RBAC !== "true" || env.GEO_INVENTORY_ENABLED !== "true") {
    return error(404, "not_found");
  }
  if (!env.GEO_DB) return error(503, "database_unavailable");
  if (!data.platformId || !data.identity) return error(403, "admin_required");
  return handleInventory(request, env.GEO_DB, {
    kind: "reviewer", platformId: data.platformId, identity: data.identity,
  }, Number(env.GEO_INVENTORY_VALIDITY_MS), env.GEO_PUBLIC_BUCKET);
};
