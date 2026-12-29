import { reportEvents } from "../../../src/events.ts";
import { error, type Env } from "../../../src/http.ts";

export const onRequest: PagesFunction<Env> = ({ request, env }) =>
  request.method === "GET" ? reportEvents(request, env, true) : error(405, "method_not_allowed");
