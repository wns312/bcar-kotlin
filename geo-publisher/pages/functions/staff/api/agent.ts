import { queryAgent } from "../../../src/agent.ts";
import type { Env } from "../../../src/http.ts";

export const onRequest: PagesFunction<Env, string, { actor: string }> = ({ request, env, data }) =>
  queryAgent(request, env, data.actor, {
    name: env.STAFF_AGENT_FUNCTION,
    region: env.STAFF_AGENT_REGION,
    accessKeyId: env.STAFF_AGENT_ACCESS_KEY_ID,
    secretAccessKey: env.STAFF_AGENT_SECRET_ACCESS_KEY,
  });
