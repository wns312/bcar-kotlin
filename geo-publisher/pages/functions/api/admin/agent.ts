import { queryAgent } from "../../../src/agent.ts";
import type { Env } from "../../../src/http.ts";

export const onRequest: PagesFunction<Env, string, { actor: string }> = ({ request, env, data }) =>
  queryAgent(request, env, data.actor, {
    name: env.AGENT_FUNCTION,
    region: env.AGENT_REGION,
    accessKeyId: env.AGENT_ACCESS_KEY_ID,
    secretAccessKey: env.AGENT_SECRET_ACCESS_KEY,
  });
