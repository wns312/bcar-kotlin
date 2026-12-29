import { error, isAdminOrigin, serve } from "../../../src/http.ts";
import type { Env } from "../../../src/http.ts";
import { staffActor } from "../../../src/staff.ts";

const staffRoutes = /^\/staff\/api\/(?:agent|approvals|events|internal-browser|listing|margins|push|consultations(?:\/BCAR-[0-9A-F]{16})?)\/?$/;

export const onRequest: PagesFunction<Env, string, { actor: string }> = ({ request, env, data, next }) =>
  serve(async () => {
    if (!env.GEO_PUBLIC_BUCKET || !isAdminOrigin(request, env)) return error(404, "not_found");
    // New platform APIs must never become staff routes through a shared flag.
    if (!staffRoutes.test(new URL(request.url).pathname)) return error(404, "not_found");
    const actor = await staffActor(request, env);
    if (!actor) return error(401, "login_required");
    data.actor = actor;
    return next();
  });
