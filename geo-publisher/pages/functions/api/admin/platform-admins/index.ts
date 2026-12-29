import { platformAdmins, type PlatformActor } from "../../../../src/platform-admins.ts";
import type { Env } from "../../../../src/http.ts";

export const onRequest: PagesFunction<Env, string, PlatformActor> = ({ request, env, data }) =>
  platformAdmins(request, env, data);
