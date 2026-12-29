import { error, isAdminOrigin, json, readJson } from "../../../src/http.ts";
import type { Env } from "../../../src/http.ts";
import { pushEndpoint } from "../../../src/push.ts";

export const onRequest: PagesFunction<Env, string, { actor: string; platformId?: string; master?: boolean }> = async ({ request, env, data }) => {
  if (!env.GEO_PUBLIC_BUCKET || !isAdminOrigin(request, env) || !env.GEO_PUSH_PUBLIC_KEY) {
    return error(404, "not_found");
  }
  if (request.method === "GET") return json({ publicKey: env.GEO_PUSH_PUBLIC_KEY });
  if (request.method !== "POST") return error(405, "method_not_allowed");

  const { action, endpoint, p256dh, auth } = await readJson(request, 4096);
  if (!pushEndpoint(endpoint)) return error(400, "invalid_endpoint");
  const db = env.GEO_DB!;
  const actor = data.platformId && !data.master ? data.platformId : data.actor;
  if (action === "status") {
    const record = await db.prepare("SELECT 1 FROM consultation_push_devices WHERE endpoint=? AND actor=?")
      .bind(endpoint, actor).first();
    return json({ enabled: !!record });
  }
  if (action === "remove") {
    await db.prepare("DELETE FROM consultation_push_devices WHERE endpoint=? AND actor=?")
      .bind(endpoint, actor).run();
    return json({ enabled: false });
  }
  if (action !== "subscribe" || typeof p256dh !== "string" || !/^B[A-Za-z0-9_-]{86}$/.test(p256dh)
    || typeof auth !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(auth)) return error(400, "invalid_subscription");
  try {
    const bytes = Uint8Array.from(atob(p256dh.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
    await crypto.subtle.importKey("raw", bytes, { name: "ECDH", namedCurve: "P-256" }, false, []);
  } catch {
    return error(400, "invalid_subscription");
  }

  // A new subscription starts after existing inquiries. Refreshes preserve outstanding alerts.
  const result = await db.prepare(`INSERT INTO consultation_push_devices(endpoint,actor,p256dh,auth,last_id)
    VALUES(?,?,?,?,(SELECT COALESCE(MAX(id),0) FROM consultations))
    ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth
    WHERE actor=excluded.actor`).bind(endpoint, actor, p256dh, auth).run();
  return result.meta.changes ? json({ enabled: true }) : error(409, "device_already_registered");
};
