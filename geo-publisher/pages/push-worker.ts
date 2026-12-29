import { buildPushPayload } from "@block65/webcrypto-web-push";
import { uuidPattern } from "./src/http.ts";
import { pushEndpoint } from "./src/push.ts";

interface Bindings {
  GEO_DB: D1Database;
  ACCESS_ADMIN_EMAILS: string;
  GEO_PUSH_PUBLIC_KEY: string;
  GEO_PUSH_PRIVATE_KEY: string;
}
interface Device {
  endpoint: string;
  actor: string;
  auth: string;
  p256dh: string;
  last_id: number;
  failures: number;
}

function lifetime() {
  const kst = new Date(Date.now() + 9 * 3600000);
  if (kst.getUTCHours() < 8 || kst.getUTCHours() >= 22) return 0;
  // Do not keep an offline device's alert queued past the start of quiet hours.
  const now = kst.getTime();
  return Math.min(3600, Math.floor((kst.setUTCHours(22, 0, 0, 0) - now) / 1000));
}

async function deliver(env: Bindings, device: Device, claim: string, latest: number) {
  const db = env.GEO_DB;
  const { endpoint, actor, auth, p256dh } = device;
  const remove = () => db.prepare("DELETE FROM consultation_push_devices WHERE endpoint=? AND claim=?")
    .bind(endpoint, claim).run();
  const allowed = actor.startsWith("staff:")
    ? await db.prepare("SELECT 1 FROM staff_accounts WHERE id=?").bind(actor).first()
    : uuidPattern.test(actor)
      ? await db.prepare("SELECT 1 FROM platform_permissions WHERE id=? AND can_review").bind(actor).first()
      : env.ACCESS_ADMIN_EMAILS.split(",").some(a => a.trim().toLowerCase() === actor);
  if (!pushEndpoint(endpoint) || !allowed) return remove();
  const count = await db.prepare("SELECT COUNT(*) AS total FROM legacy_consultations WHERE id>? AND id<=?")
    .bind(device.last_id, latest).first<number>("total");
  const advance = () => db.prepare("UPDATE consultation_push_devices SET last_id=?, failures=0, next_attempt=0, claim=NULL WHERE endpoint=? AND claim=?")
    .bind(latest, endpoint, claim).run();
  if (!count) {
    await advance();
    return;
  }
  let status = 0;
  try {
    const ttl = lifetime();
    if (!ttl) return;
    const payload = await buildPushPayload({ data: { count }, options: { ttl, urgency: "high" } },
      { endpoint, keys: { auth, p256dh }, expirationTime: null },
      { subject: "https://bcarmotors.com/", publicKey: env.GEO_PUSH_PUBLIC_KEY, privateKey: env.GEO_PUSH_PRIVATE_KEY });
    if (!lifetime()) return;
    const result = await fetch(endpoint, { ...payload, redirect: "error", signal: AbortSignal.timeout(10000) });
    status = result.status;
  } catch {
    // Never log the URL, subscription keys or provider response.
  }
  if (status === 404 || status === 410) return remove();
  if (status >= 200 && status < 300) {
    await advance();
    return;
  }
  const delay = Math.min(60, 2 ** device.failures) * 60000;
  await db.prepare("UPDATE consultation_push_devices SET failures=failures+1, next_attempt=?, claim=NULL WHERE endpoint=? AND claim=?")
    .bind(Date.now() + delay, endpoint, claim).run();
  throw new Error("Push delivery failed");
}

export default {
  async scheduled(_event: ScheduledController, env: Bindings) {
    if (!lifetime()) return;
    const db = env.GEO_DB;
    const latest = await db.prepare("SELECT MAX(id) AS latest FROM consultations").first<number>("latest");
    if (!latest) return;
    const claim = crypto.randomUUID();
    const now = Date.now();
    const devices = await db.prepare(`UPDATE consultation_push_devices SET claim=?, next_attempt=?
      WHERE endpoint IN (SELECT endpoint FROM consultation_push_devices WHERE last_id<? AND next_attempt<=?
      ORDER BY next_attempt LIMIT 8) RETURNING *`).bind(claim, now + 120000, latest, now).all<Device>();
    const results = await Promise.allSettled(devices.results.map(device => deliver(env, device, claim, latest)));
    if (results.some(r => r.status === "rejected")) throw new Error("Check consultation push delivery");
  }
};
