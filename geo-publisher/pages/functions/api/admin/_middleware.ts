import { verifyAdmin } from "../../../src/access.ts";
import { error, serve } from "../../../src/http.ts";
import type { Env } from "../../../src/http.ts";

export const onRequest: PagesFunction<Env, string, { actor: string }> = ({ request, env, data, next }) =>
  serve(async () => {
    data.actor = await verifyAdmin(request, env);
    if (!env.GEO_DB) return error(503, "database_unavailable");
    return next();
  });
