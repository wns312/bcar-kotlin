import { accounts } from "../../../src/staff.ts";
import type { Env } from "../../../src/http.ts";

export const onRequest: PagesFunction<Env, string, { actor: string }> = ({ request, env, data }) =>
  accounts(request, env, data.actor);
