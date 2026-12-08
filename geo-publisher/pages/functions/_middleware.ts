import { verifyAdmin } from "../src/access.ts";
import { RequestError, serve } from "../src/http.ts";
import type { Env } from "../src/http.ts";
import { fromPreview } from "../src/preview.ts";

const readableFiles = new Set(["/", "/styles.css", "/app.js", "/robots.txt", "/sitemap.xml"]);
const readableSections = /^\/(cars|reports|photos|assets)(?:\/|$)/;

export const onRequest: PagesFunction<Env> = ({ request, env, next }) => {
  if (!env.GEO_PREVIEW_BUCKET) return next();
  return serve(async () => {
    const admins = (env.ACCESS_ADMIN_EMAILS ?? "").split(",").map(value => value.trim().toLowerCase());
    const identity = await verifyAdmin(request, {
      ...env,
      ACCESS_ADMIN_EMAILS: [env.ACCESS_ADMIN_EMAILS, env.GEO_REVIEW_EMAILS].filter(Boolean).join(","),
    });
    const path = new URL(request.url).pathname;
    const readOnly = request.method === "GET" || request.method === "HEAD";
    if (!admins.includes(identity) && (!readOnly || !(readableFiles.has(path) || readableSections.test(path)))) {
      throw new RequestError(403, "admin_required");
    }
    const appRoute = path === "/admin" || path.startsWith("/admin/") || path.startsWith("/api/");
    const response = (readOnly && !appRoute
      ? await fromPreview(env.GEO_PREVIEW_BUCKET, path, request.method === "HEAD")
      : undefined) ?? await next();
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Robots-Tag", "noindex, nofollow");
    return new Response(response.body, { status: response.status, headers });
  });
};
