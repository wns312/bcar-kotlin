import { verifyAdmin } from "../../src/access.ts";
import { serve } from "../../src/http.ts";
import type { Env } from "../../src/http.ts";

export const onRequest: PagesFunction<Env> = ({ request, env, next }) =>
  serve(async () => {
    await verifyAdmin(request, env);
    const response = await next();
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Robots-Tag", "noindex, nofollow");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Content-Security-Policy", "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    return new Response(response.body, { status: response.status, headers });
  });
