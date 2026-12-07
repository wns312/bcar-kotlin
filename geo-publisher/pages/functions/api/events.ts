import { recordEvent } from "../../src/events.ts";
import { error, serve } from "../../src/http.ts";
import type { Env } from "../../src/http.ts";

export const onRequest: PagesFunction<Env> = ({ request, env }) =>
  request.method === "POST" ? serve(() => recordEvent(request, env)) : error(405, "method_not_allowed");
