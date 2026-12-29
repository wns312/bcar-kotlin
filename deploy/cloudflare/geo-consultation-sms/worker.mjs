const endpoint = "https://api.solapi.com/messages/v4/send-many/detail";
const inbox = "https://admin.chakeycatch.com/admin/#/inbox";
const encode = new TextEncoder();

function quietHours() {
  const hourKST = (new Date().getUTCHours() + 9) % 24;
  return hourKST >= 22 || hourKST < 8;
}

async function authorization(env) {
  const salt = crypto.randomUUID().replaceAll("-", "");
  const date = new Date().toISOString();
  const key = await crypto.subtle.importKey("raw", encode.encode(env.SOLAPI_API_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, encode.encode(date + salt));
  const signature = Array.from(new Uint8Array(mac), byte => byte.toString(16).padStart(2, "0")).join("");
  return `HMAC-SHA256 apiKey=${env.SOLAPI_API_KEY}, date=${date}, salt=${salt}, signature=${signature}`;
}

async function submit(env, to, auth, count) {
  // Only the operator number configured as a secret is eligible for delivery.
  const message = {
    type: "SMS", autoTypeDetect: false, to, from: env.SMS_FROM,
    text: `[BCAR] 새 구매상담 ${count}건\n${inbox}`,
  };
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: auth, "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [message] }),
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });
    if (response.status === 429) return "pending";
    if (response.status >= 400 && response.status < 500 && response.status !== 408) return "failed";
    if (!response.ok) return "unknown";
    const result = await response.json();
    if (result.failedMessageList?.length) return "failed";
    return result.groupInfo?.count?.registeredSuccess === 1 && result.failedMessageList?.length === 0
      ? "accepted" : "unknown";
  } catch {
    // A timeout may occur after the provider accepted a paid send. Do not resend blindly.
    return "unknown";
  }
}

async function notify(env, recipient, to) {
  const db = env.GEO_DB;
  const batch = crypto.randomUUID();
  const now = Date.now();
  const auth = await authorization(env);
  // New requests and retries share one short text per recipient per tick.
  // Only one concurrent invocation can claim each row.
  const claim = await db.prepare(`UPDATE consultation_sms
    SET state='sending', batch=?, attempted_at=?, attempts=attempts+1
    WHERE recipient=? AND state='pending' AND (attempted_at IS NULL OR attempted_at <= ?)
      AND NOT EXISTS (SELECT 1 FROM consultation_scope WHERE consultation_id=consultation_sms.consultation_id)`)
    .bind(batch, now, recipient, now - 60000).run();
  if (!claim.meta.changes) return true;
  // The database request may finish after 22:00. Defer without spending a retry.
  if (quietHours()) {
    await db.prepare(`UPDATE consultation_sms
      SET state='pending', batch=NULL, attempted_at=NULL, attempts=attempts-1
      WHERE batch=? AND state='sending'`).bind(batch).run();
    return true;
  }
  const state = await submit(env, to, auth, claim.meta.changes);
  await db.prepare(`UPDATE consultation_sms
    SET state=CASE WHEN ?='pending' AND attempts>=3 THEN 'failed' ELSE ? END
    WHERE batch=? AND state='sending'`).bind(state, state, batch).run();
  return state === "accepted";
}

export default {
  async scheduled(_event, env) {
    if (env.SMS_ENABLED !== "true" || quietHours()) return;
    const recipients = [env.SMS_TO_1, env.SMS_TO_2];
    if (!env.GEO_DB || !env.SOLAPI_API_KEY || !env.SOLAPI_API_SECRET ||
        recipients.some(number => !/^010\d{8}$/.test(number ?? "")) ||
        recipients[0] === recipients[1] || !/^\d{8,11}$/.test(env.SMS_FROM ?? "")) {
      throw new Error("Consultation SMS is not configured");
    }
    const results = await Promise.allSettled(recipients.map((to, i) => notify(env, i + 1, to)));
    if (results.some(result => result.status === "rejected" || !result.value)) {
      throw new Error("Consultation SMS was not confirmed. Check the outbox.");
    }
  },
};
