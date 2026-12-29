import type { PlatformActor } from "../../../src/platform-admins.ts";
import { verifyPlatformApi } from "../../../src/access.ts";
import { error, serve } from "../../../src/http.ts";
import type { Env } from "../../../src/http.ts";

export const onRequest: PagesFunction<Env, string, PlatformActor> = ({ request, env, data, next }) =>
  serve(async () => {
    Object.assign(data, await verifyPlatformApi(request, env));
    if (!env.GEO_DB) return error(503, "database_unavailable");
    return next();
  });
