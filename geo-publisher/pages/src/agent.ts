import { AwsClient } from "aws4fetch";
import { error, isAdminOrigin, json, readJson } from "./http.ts";
import type { Env } from "./http.ts";

const jobIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sources = new Set(["get_batch_status", "get_batch_logs", "get_batch_error_logs", "get_collection_stats", "get_geo_status"]);

interface AgentConfig {
  name?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
}

// Each portal selects its own Lambda after authentication in its parent middleware.
export async function queryAgent(request: Request, env: Env, actor: string, config: AgentConfig): Promise<Response> {
  if (!actor || !isAdminOrigin(request, env) || !env.GEO_PUBLIC_BUCKET || env.GEO_PUBLIC_LIVE !== "true") {
    return error(404, "not_found");
  }
  const { name, region, accessKeyId, secretAccessKey } = config;
  if (!name || !/^[\w-]{1,64}$/.test(name) || !region || !/^[a-z0-9-]+$/.test(region) || !accessKeyId || !secretAccessKey) {
    return request.method === "GET" ? json({ enabled: false }) : error(503, "agent_unavailable");
  }
  if (request.method === "GET") return json({ enabled: true });
  if (request.method !== "POST") return error(405, "method_not_allowed");
  const input = await readJson(request, 4096);
  const message = typeof input.message === "string" ? input.message.trim() : "";
  const jobId = input.jobId;
  if (!message || message.length > 500 || Object.keys(input).some(key => key !== "message" && key !== "jobId") ||
      (jobId !== undefined && (typeof jobId !== "string" || !jobIdPattern.test(jobId)))) {
    return error(400, "invalid_request");
  }
  const client = new AwsClient({ service: "lambda", region, accessKeyId, secretAccessKey, retries: 0 });
  const url = `https://lambda.${region}.amazonaws.com/2015-03-31/functions/${name}/invocations`;
  try {
    const result = await client.fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, redirect: "manual",
      body: JSON.stringify({ message, jobId }), signal: AbortSignal.timeout(40000),
    });
    if (!result.ok || result.headers.has("X-Amz-Function-Error")) return error(502, "lookup_failed");
    const reply = await result.json<{ answer?: string; source?: string; jobId?: string }>();
    if (typeof reply.answer !== "string" || !reply.answer || reply.answer.length > 4096 ||
        (reply.source !== undefined && !sources.has(reply.source)) ||
        (reply.jobId !== undefined && (typeof reply.jobId !== "string" || !jobIdPattern.test(reply.jobId)))) {
      return error(502, "lookup_failed");
    }
    return json({ answer: reply.answer, source: reply.source, jobId: reply.jobId });
  } catch {
    return error(502, "lookup_failed");
  }
}
