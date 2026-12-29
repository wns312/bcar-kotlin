import { error, isAdminOrigin, serve } from "../../../src/http.ts";
import type { Env } from "../../../src/http.ts";
import { staffActor } from "../../../src/staff.ts";

export const onRequest: PagesFunction<Env, string, { actor: string }> = ({ request, env, data, next }) =>
  serve(async () => {
    if (!env.GEO_PUBLIC_BUCKET || !isAdminOrigin(request, env)) return error(404, "not_found");
    if (env.GEO_PARTNER_ENABLED === "true" &&
        !/^\/staff\/api\/(?:push|consultations(?:\/BCAR-[0-9A-F]{16})?)\/?$/.test(new URL(request.url).pathname)) {
      return error(403, "insufficient_role");
    }
    const actor = await staffActor(request, env);
    if (!actor) return error(401, "login_required");
    data.actor = actor;
    return next();
  });
