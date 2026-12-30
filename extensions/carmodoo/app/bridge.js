// Injected in Chrome's isolated world, on the partner origin only. Login and
// cookies stay in the portal. No externally connectable messages or DOM bridge.
async function inPortal(payload) {
  if (location.origin !== "https://chakeycatch.com" || location.pathname !== "/partner/") {
    return { error: "login_required" };
  }
  const response = await fetch("/api/partner/inventory/carmodoo", {
    method: payload ? "POST" : "GET",
    credentials: "same-origin", redirect: "manual", cache: "no-store",
    signal: AbortSignal.timeout(15000),
    headers: { "X-Chakey-Request": "partner", "Content-Type": "application/json" },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  if (response.status === 404) return { error: "not_enabled" };
  if (response.status === 401 || response.type === "opaqueredirect" ||
      !response.headers.get("content-type")?.includes("application/json")) return { error: "login_required" };
  const result = await response.json();
  return response.ok ? result : { error: result.error || "unavailable" };
}

export async function partner(payload = null) {
  try {
    const [tab] = await chrome.tabs.query({ url: "https://chakeycatch.com/partner/", currentWindow: true });
    if (!tab) return { error: "login_required" };
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, func: inPortal, args: [payload],
    });
    return frame?.result || { error: "unavailable" };
  } catch {
    return { error: "unavailable" };
  }
}
