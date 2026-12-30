import { shops, showShopMenu } from "../src/shops.ts";
import { portal } from "../src/onboarding/portal.ts";
import { onboardingEnabled } from "../src/onboarding/shared.ts";
import { partner } from "../src/partner.ts";
import { themePath } from "../src/themes.ts";
import { indexNowKey } from "../src/indexnow.ts";
import { staffActor, staffSession } from "../src/staff.ts";
import { recordAgent } from "../src/agents.ts";
import { inAppSource } from "../src/in-app.ts";
import { protectAdminPage, verifyAdmin, verifyPlatformPage } from "../src/access.ts";
import { adminOrigin, customerMode, customerOrigin, error, isAdminOrigin, isCustomerOrigin, RequestError, serve } from "../src/http.ts";
import type { Env } from "../src/http.ts";
import { fromPreview, fromPublic } from "../src/preview.ts";

const readableFiles = new Set(["/", "/styles.css", "/app.js", "/robots.txt", "/sitemap.xml"]);
const readableSections = /^\/(cars|reports|photos|assets)(?:\/|$)/;
const naverVerification = '<meta name="naver-site-verification" content="6bf597a86fe1afc0408e105f85390fa53c458adc" />';

async function serveProduction(request: Request, env: Env, next: () => Promise<Response>, waitUntil: ExecutionContext["waitUntil"]): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const mode = customerMode(env);
  const customerHost = url.origin === customerOrigin;
  const adminHost = url.origin === adminOrigin;
  const adminPage = path === "/admin" || path.startsWith("/admin/") || path === "/admin.js" || path === "/admin.css";
  const staffPage = path === "/staff" || path.startsWith("/staff/");
  if ((adminHost && path.startsWith("/admin/dealerships/")) ||
      (customerHost && path.startsWith("/partner/"))) return portal(request, env);
  if (adminHost) {
    if (!isAdminOrigin(request, env)) return error(404, "not_found");
    const read = request.method === "GET" || request.method === "HEAD";
    if (read && path === "/") {
      return new Response(null, { status: 302, headers: {
        Location: "/staff/" + url.search, "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow",
      } });
    }
    if (read && path === "/robots.txt") {
      return new Response(request.method === "HEAD" ? null : "User-agent: *\nDisallow: /\n");
    }
    if (!adminPage && !staffPage && !path.startsWith("/api/admin/") &&
        path !== "/styles.css" && !path.startsWith("/assets/")) return error(404, "not_found");
  } else if (!isCustomerOrigin(request, env)) {
    return error(404, "not_found");
  } else if (customerHost) {
    // Explicitly allow only customer routes on the host without admin Access policies.
    if (path==="/shops" || path.startsWith("/shops/")) return shops(request,env);
    if (path.startsWith("/api/partner/")) return partner(request, env);
    if (path === "/api/consultations" || path === "/api/events") return next();
    if (!readableFiles.has(path) && !readableSections.test(path) && path !== `/${indexNowKey}.txt`) {
      return error(404, "not_found");
    }
  } else if (mode === "live" && (request.method === "GET" || request.method === "HEAD") &&
      (path === "/" || path === "/index.html" || path === "/robots.txt" || path === "/sitemap.xml" ||
       /^\/(cars|reports|photos)(?:\/|$)/.test(path))) {
    // Preserve filters and campaign attribution. Never forward POST bodies or staff sessions.
    return Response.redirect(customerOrigin + (path === "/index.html" ? "/" : path) + url.search, 301);
  }
  if (staffPage) {
    if (env.GEO_PUBLIC_LIVE !== "true") return error(404, "not_found");
    if (path.startsWith("/staff/api/")) return next();
    if (path === "/staff/login" || path === "/staff/logout") return staffSession(request, env, path === "/staff/logout");
    if (request.method !== "GET" && request.method !== "HEAD") return error(405, "method_not_allowed");
    if (path === "/staff") return new Response(null, { status: 308, headers: { Location: "/staff/" } });
    let asset: string;
    if (path === "/staff/login.js") asset = path;
    else if (path === "/staff/") asset = await staffActor(request, env) ? "/staff/dashboard.html" : "/staff/login.html";
    else {
      const files = new Map([
        ["/staff/traffic.js", "/admin/traffic.js"], ["/staff/agent.js", "/admin/agent.js"],
        ["/staff/admin.js", "/admin.js"], ["/staff/admin.css", "/admin.css"], ["/staff/alerts.js", "/admin/alerts.js"],
      ]);
      const file = files.get(path);
      if (!file) return error(404, "not_found");
      if (!await staffActor(request, env)) return error(401, "login_required");
      asset = file;
    }
    const result = await fromPublic(env.GEO_PUBLIC_BUCKET, asset, request.method === "HEAD");
    return result ? protectAdminPage(result, adminHost) : error(503, "staff_unavailable");
  }
  let admin;
  if (adminPage) {
    try {
      admin = await verifyPlatformPage(request, env);
    } catch (caught) {
      if (!(caught instanceof RequestError) || caught.code !== "reauth_required" ||
          request.method !== "GET" || !request.headers.get("Accept")?.includes("text/html")) throw caught;
      return protectAdminPage(new Response(
        '<!doctype html><html lang="ko"><meta charset="utf-8"><title>재인증 필요</title>' +
        '<p>계정 권한이 변경되었습니다. <a href="/cdn-cgi/access/logout">로그아웃 후 다시 인증</a>해 주세요.</p></html>',
        { status: 401, headers: { "Content-Type": "text/html; charset=utf-8" } },
      ));
    }
  } else if (env.GEO_PUBLIC_LIVE !== "true") await verifyAdmin(request, env);
  if (path.startsWith("/api/")) return next();
  if (request.method !== "GET" && request.method !== "HEAD") return error(405, "method_not_allowed");
  if (env.GEO_PUBLIC_LIVE === "true" && path === `/${indexNowKey}.txt`) {
    return new Response(request.method === "HEAD" ? null : indexNowKey, { headers: {
      "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300",
      "X-Robots-Tag": "noindex", "X-Content-Type-Options": "nosniff",
    } });
  }
  if (!adminPage && !readableFiles.has(path) && !readableSections.test(path)) return error(404, "not_found");
  const manageOperators = adminHost && env.GEO_PLATFORM_RBAC === "true";
  const asset = await fromPublic(env.GEO_PUBLIC_BUCKET, path, request.method === "HEAD",
    manageOperators ? env.GEO_ADMIN_RELEASE : undefined);
  if (!asset) return error(503, "inventory_unavailable");
  // Preserve campaign tags and inventory filters on same-site slash redirects.
  if (asset.status === 308 && (path === "/cars" || path.startsWith("/cars/"))) {
    asset.headers.set("Location", path + "/" + url.search);
  }
  if (!adminPage && asset.status === 200) {
    // The public renderer marks only live listing documents for indexing.
    if (env.GEO_PUBLIC_LIVE === "true" && !(customerHost && mode === "verify") &&
        (path === "/robots.txt" || path === "/sitemap.xml" ||
        (themePath.test(path) && path.endsWith("/")) ||
        /^\/(?:cars\/(?:[a-z][a-z0-9]{5,23}\/)?)?$/.test(path))) {
      asset.headers.delete("X-Robots-Tag");
    }
    // Only public, non-inventory resources can be reused without rechecking a release.
    if (path === "/assets/pretendard.woff2" || path === "/assets/chakey-ui.woff2") {
      asset.headers.set("Cache-Control", "private, max-age=2592000");
    }
    if ((path === "/styles.css" || path === "/app.js") && url.searchParams.has("v")) {
      asset.headers.set("Cache-Control", "private, max-age=86400");
    }
    const write = recordAgent(request, env, path);
    if (write) waitUntil(write.catch(() => console.error("GEO agent event failed")));
    const app = !write && env.GEO_EVENTS_ENABLED === "true" && request.method === "GET" &&
      (path === "/" || path === "/index.html" || path.startsWith("/cars/")) &&
      asset.headers.get("Content-Type")?.startsWith("text/html") && inAppSource(request.headers);
    const verifyNaver = customerHost && mode === "live" && path === "/" && request.method === "GET" &&
      asset.headers.get("Content-Type")?.startsWith("text/html");
    const menu = customerHost && request.method==="GET" &&
      asset.headers.get("Content-Type")?.startsWith("text/html") && (path==="/" || path.startsWith("/cars/")) &&
      await showShopMenu(env);
    if (!write && !app && !verifyNaver && !menu) return asset;
    const rewriter = new HTMLRewriter();
    if (menu) rewriter.on("header.site-header nav .nav-inventory", {
      element(link) { link.after('<a href="/shops/">상사 매물</a>',{html:true}); }
    });
    if (verifyNaver) {
      rewriter.on("head", {
        element(head) { head.prepend(naverVerification, { html: true }); },
      });
    }
    if (write || app) {
      // A cloud browser may sign the document GET but omit those headers on
      // analytics POSTs. Don't let app.js create a second, anonymous visit.
      rewriter.on("body[data-geo-events]", {
        element(body) {
          if (app) body.setAttribute("data-geo-app", app);
          else body.removeAttribute("data-geo-events");
        },
      });
    }
    return rewriter.transform(asset);
  }
  return adminPage ? protectAdminPage(asset, adminHost, admin, manageOperators, onboardingEnabled(env) && !!env.GEO_ONBOARDING_RELEASE) : asset;
}

export const onRequest: PagesFunction<Env> = ({ request, env, next, waitUntil }) => {
  if (env.GEO_PUBLIC_BUCKET) {
    return serve(() => serveProduction(request, env, next, waitUntil));
  }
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
