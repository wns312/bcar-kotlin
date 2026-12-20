// Delivery never follows redirects or posts to arbitrary URLs supplied by browsers.
export function pushEndpoint(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const { protocol, hostname, pathname, username, password, port, hash } = new URL(value);
    if (protocol !== "https:" || username || password || port || hash || pathname.length < 2) return false;
    return hostname === "web.push.apple.com" || hostname === "updates.push.services.mozilla.com"
      || (hostname === "fcm.googleapis.com" && /^\/(fcm\/send|wp)\//.test(pathname));
  } catch {
    return false;
  }
}
