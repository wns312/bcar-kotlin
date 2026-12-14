const manifest = "geo-public/approvals.json";
const actions = new Set(["PutObject", "CopyObject", "CompleteMultipartUpload"]);

export default {
  async queue(batch, env) {
    const changed = batch.messages.some(({ body }) =>
      body?.bucket === "bcar-image-storage" && body?.object?.key === manifest && actions.has(body.action)
    );
    if (!changed) return;

    // Send only a wake-up. Lambda reads the current private manifest itself.
    if (!env.APPROVAL_TOKEN || !/^[a-z0-9]{10}$/.test(env.APPROVAL_API_ID ?? "")) {
      throw new Error("Approval notification is not configured");
    }
    const endpoint = `https://${env.APPROVAL_API_ID}.execute-api.ap-northeast-2.amazonaws.com/approvals`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.APPROVAL_TOKEN}` },
      redirect: "manual",
      signal: AbortSignal.timeout(18000),
    });
    if (response.status !== 204) {
      throw new Error(`Approval notification failed with HTTP ${response.status}`);
    }
  },
};
