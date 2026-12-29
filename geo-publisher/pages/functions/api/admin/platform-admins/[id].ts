import { platformAdmins, type PlatformActor } from "../../../../src/platform-admins.ts";
import type { Env } from "../../../../src/http.ts";

export const onRequest: PagesFunction<Env, "id", PlatformActor> = ({ request, env, data, params }) =>
  platformAdmins(request, env, data, String(params.id));
