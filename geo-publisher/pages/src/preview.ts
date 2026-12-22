import { themeCatalogPath, themePath } from "./themes.ts";
import { error, RequestError } from "./http.ts";
import type { Env } from "./http.ts";
import { loadMargins, priceResponse } from "./margins.ts";

const previewPrefix = "geo-preview/inventory";
const publicPrefix = "geo-public/inventory";
const fingerprint = /^[0-9a-f]{64}$/;
const regularPath = /^[a-zA-Z0-9_.\/-]+$/;
const imageTypes = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function objectResponse(object: R2ObjectBody, head: boolean, type?: string): Promise<Response> {
  const headers = new Headers({
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow",
    "Content-Type": type ?? object.httpMetadata?.contentType ?? "application/octet-stream",
  });
  if (head) await object.body.cancel();
  return new Response(head ? null : object.body, { headers });
}

export async function fromPreview(
  bucket: R2Bucket | undefined,
  pathname: string,
  head = false,
): Promise<Response | undefined> {
  return fromRelease(bucket, pathname, head, previewPrefix);
}

export async function fromPublic(
  bucket: R2Bucket | undefined,
  pathname: string,
  head = false,
): Promise<Response | undefined> {
  return fromRelease(bucket, pathname, head, publicPrefix);
}

async function fromRelease(
  bucket: R2Bucket | undefined,
  pathname: string,
  head: boolean,
  prefix: string,
): Promise<Response | undefined> {
  if (!bucket) return;
  const pointer = await bucket.get(prefix + "/current.json");
  if (!pointer) return;
  const data: unknown = await pointer.json();
  if (!isRecord(data) || data.version !== 1 || !isRecord(data.routes)) {
    throw new RequestError(503, "preview_unavailable");
  }

  const asset = pathname.slice(1);
  const photo = /^photos\/([a-f0-9]{64})\.(jpg|png|webp)$/.exec(asset);
  if (photo && prefix === previewPrefix) return photoResponse(bucket, photo, head);

  const path = pathname.endsWith("/") ? asset + "index.html" : asset;
  if (!regularPath.test(path) || path.split("/").some(part => !part || part === "." || part === "..")) {
    return error(404, "not_found");
  }
  const isTheme = themePath.test(pathname);
  const themeResource = isTheme || themeCatalogPath.test(pathname);
  if (pathname.startsWith("/cars/themes/") && !themeResource) return error(404, "not_found");
  const urlWithoutSlash = (isTheme && !pathname.endsWith("/")) ||
    /^(?:cars|reports)(?:\/[a-z][a-z0-9]{5,23})?$/.test(path) || path === "admin";
  const file = urlWithoutSlash ? path + "/index.html" : path;
  // Public theme HTML and catalogs must only be served through the customer price transform.
  const key = themeResource && prefix === publicPrefix ? file.replace("cars/themes/", "_geo-themes/") : file;
  let objectKey: unknown;
  if (isRecord(data.entrypoints) && Object.hasOwn(data.entrypoints, key)) {
    objectKey = data.entrypoints[key];
  } else {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
    const bucketId = hash[0].toString(16).padStart(2, "0");
    const routesHash = data.routes[bucketId];
    if (typeof routesHash !== "string" || !fingerprint.test(routesHash)) return error(404, "not_found");
    const index = await bucket.get(prefix + "/objects/" + routesHash);
    if (!index) throw new RequestError(503, "preview_unavailable");
    const routes: unknown = await index.json();
    objectKey = isRecord(routes) && Object.hasOwn(routes, key) ? routes[key] : null;
  }
  if (typeof objectKey !== "string" || !fingerprint.test(objectKey)) return error(404, "not_found");
  if (photo) return objectKey === photo[1] ? photoResponse(bucket, photo, head) : error(404, "not_found");
  if (urlWithoutSlash) {
    return new Response(null, { status: 308, headers: { Location: pathname + "/", "Cache-Control": "private, no-store" } });
  }
  // Only the viewer pinned in this release is shared. Never follow the preview's current index.
  const viewer = /^reports\/v[a-f0-9]{21}\/index\.html$/.test(key);
  const priced = !head && prefix === publicPrefix && (
    themeResource || /^(?:cars\/(?:[a-z][a-z0-9]{5,23}\/)?)?index\.html$/.test(key) ||
    /^cars\/(?:catalog|pages\/\d+)\.json$/.test(key)
  );
  const [object, margins] = await Promise.all([
    bucket.get((viewer ? previewPrefix : prefix) + "/objects/" + objectKey),
    priced ? loadMargins(bucket) : undefined,
  ]);
  if (!object) throw new RequestError(503, "preview_unavailable");
  const response = await objectResponse(object, head);
  return margins ? priceResponse(response, key, margins.bands, margins.editVersion) : response;
}

export async function photoResponse(bucket: R2Bucket, photo: RegExpExecArray, head: boolean): Promise<Response> {
  const [, hash, suffix] = photo;
  const original = await bucket.get(`assets/sha256/${hash.slice(0, 2)}/${hash}`);
  if (!original) return error(404, "not_found");
  return objectResponse(original, head, imageTypes[suffix as keyof typeof imageTypes]);
}

export async function siteAsset(env: Env, origin: string, path: string): Promise<Response> {
  if (env.GEO_PUBLIC_BUCKET) {
    return (await fromPublic(env.GEO_PUBLIC_BUCKET, path)) ?? error(503, "inbox_unavailable");
  }
  return (await fromPreview(env.GEO_PREVIEW_BUCKET, path)) ??
    (await env.ASSETS?.fetch(new URL(path, origin).href)) ??
    error(503, "inbox_unavailable");
}
