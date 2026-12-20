import { error, isSiteOrigin, serve } from "../../../src/http.ts";
import type { Env } from "../../../src/http.ts";
import { staffActor } from "../../../src/staff.ts";

export const onRequest: PagesFunction<Env, string, { actor: string }> = ({ request, env, data, next }) =>
  serve(async () => {
    if (!env.GEO_PUBLIC_BUCKET || !isSiteOrigin(request, env)) return error(404, "not_found");
    const actor = await staffActor(request, env);
    if (!actor) return error(401, "login_required");
    data.actor = actor;
    return next();
  });
