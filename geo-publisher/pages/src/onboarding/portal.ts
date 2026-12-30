import { protectAdminPage, verifyPartnerIdentity, verifyPlatformPage } from "../access.ts";
import { adminOrigin, customerOrigin, error, type Env } from "../http.ts";
import { account } from "./account.ts";
import { onboardingEnabled } from "./shared.ts";

// The two hosts share only static UI assets. Never route personal data via R2.
export async function portal(request: Request, env: Env) {
  if (!onboardingEnabled(env)) return error(404, "not_found");
  const { origin, pathname } = new URL(request.url);
  const admin = origin === adminOrigin;
  if (!admin && origin !== customerOrigin) return error(404, "not_found");
  if (!admin && pathname === "/partner/account") return account(request, env);
  if (request.method !== "GET" && request.method !== "HEAD") return error(405, "method_not_allowed");
  const base = admin ? "/admin/dealerships/" : "/partner/";
  if (!pathname.startsWith(base)) return error(404, "not_found");
  const file = pathname.slice(base.length) || "index.html";
  const mime = new Map([["index.html", "text/html"], ["portal.css", "text/css"], ["portal.js", "text/javascript"], ["stock.js", "text/javascript"]]).get(file);
  if (!mime) return error(404, "not_found");
  if (admin) await verifyPlatformPage(request, env);
  else await verifyPartnerIdentity(request, env);
  const release = env.GEO_ONBOARDING_RELEASE;
  if (!release || !/^[a-f0-9]{64}$/.test(release)) return error(503, "portal_unavailable");
  const object = await env.GEO_PUBLIC_BUCKET?.get("geo-public/onboarding/" + release + "/" + file);
  if (!object) return error(503, "portal_unavailable");
  return protectAdminPage(new Response(request.method === "HEAD" ? null : object.body, {
    headers: { "Content-Type": mime + "; charset=utf-8", "Referrer-Policy": "no-referrer" },
  }));
}
