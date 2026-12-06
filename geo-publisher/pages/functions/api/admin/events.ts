import { reportEvents } from "../../../src/events.ts";
import { error } from "../../../src/http.ts";
import type { Env } from "../../../src/http.ts";

export const onRequest: PagesFunction<Env> = ({ request, env }) =>
  request.method === "GET" ? reportEvents(request, env.GEO_DB!) : error(405, "method_not_allowed");
