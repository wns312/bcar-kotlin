import { themeCatalogPath, themePath } from "./themes.ts";
import { error, RequestError } from "./http.ts";
import type { Env } from "./http.ts";
import { loadMargins, priceResponse } from "./margins.ts";

const previewPrefix = "geo-preview/inventory";
const publicPrefix = "geo-public/inventory";
const fingerprint = /^[0-9a-f]{64}$/;
const regularPath = /^[a-zA-Z0-9_.\/-]+$/;
const imageTypes = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" } as const;
const originalPath = /^photos\/([a-f0-9]{64})\.(jpg|png|webp)$/;
const cardPath = /^photos\/cards-v1\/[a-f0-9]{64}\.webp$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// One public release per isolate. Always revalidate the pointer, including for
// hits and misses. Never fall back to old permissions if R2 is unavailable.
type Release = { routes: Record<string, unknown>; entrypoints?: unknown };
let lastPublicRelease: { etag: string; data: Release } | undefined;
const photoShards = new Map<string, { hash: string; paths: Map<string, string> }>();

function hasBody(object: R2Object): object is R2ObjectBody {
  return "body" in object;
}

async function readRelease(bucket: R2Bucket, prefix: string, publicPhoto: boolean): Promise<Release | undefined> {
  // Capture the exact version used for this conditional read before yielding.
  const previous = publicPhoto ? lastPublicRelease : undefined;
  const key = prefix + "/current.json";
  const pointer = previous
    ? await bucket.get(key, { onlyIf: { etagDoesNotMatch: previous.etag } })
    : await bucket.get(key);
  if (!pointer) return;
  if (!hasBody(pointer)) {
    if (previous && pointer.etag === previous.etag) return previous.data;
    throw new RequestError(503, "preview_unavailable");
  }
  const data: unknown = await pointer.json();
  if (!isRecord(data) || data.version !== 1 || !isRecord(data.routes)) {
    throw new RequestError(503, "preview_unavailable");
  }
  const release = { routes: data.routes, entrypoints: data.entrypoints };
  if (publicPhoto && pointer.etag) lastPublicRelease = { etag: pointer.etag, data: release };
  return release;
}

async function routeObject(bucket: R2Bucket, prefix: string, id: string, hash: string, key: string, publicPhoto: boolean) {
  // A release pins immutable route shards by content hash. A changed shard
  // immediately invalidates both previously approved and previously absent URLs.
  const cached = publicPhoto ? photoShards.get(id) : undefined;
  if (cached?.hash === hash) return cached.paths.get(key);
  const index = await bucket.get(prefix + "/objects/" + hash);
  if (!index) throw new RequestError(503, "preview_unavailable");
  const routes: unknown = await index.json();
  if (!isRecord(routes)) return;
  // At most 256 shards, no photo bodies or private routes. Oversized shards
  // still resolve normally without retaining them across requests.
  if (publicPhoto && index.size <= 96 * 1024) {
    const paths = new Map<string, string>();
    for (const [path, value] of Object.entries(routes)) {
      if ((originalPath.test(path) || cardPath.test(path)) && typeof value === "string" && fingerprint.test(value)) {
        paths.set(path, value);
      }
    }
    photoShards.set(id, { hash, paths });
  }
  return Object.hasOwn(routes, key) ? routes[key] : undefined;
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

const accountFiles = new Set([
  "/admin/platform-admins.html", "/admin/platform-admins.css", "/admin/platform-admins.js",
  "/admin/accounts.html", "/assets/staff.css",
]);

export async function fromPublic(
  bucket: R2Bucket | undefined,
  pathname: string,
  head = false,
  adminRelease?: string,
): Promise<Response | undefined> {
  if (adminRelease && accountFiles.has(pathname)) {
    if (!fingerprint.test(adminRelease)) throw new RequestError(503, "admin_unavailable");
    const file = await bucket?.get(`geo-public/admin/${adminRelease}${pathname}`);
    if (!file) throw new RequestError(503, "admin_unavailable");
    return objectResponse(file, head);
  }
  return fromRelease(bucket, pathname, head, publicPrefix);
}

async function fromRelease(
  bucket: R2Bucket | undefined,
  pathname: string,
  head: boolean,
  prefix: string,
): Promise<Response | undefined> {
  if (!bucket) return;
  const asset = pathname.slice(1);
  const photo = originalPath.exec(asset);
  const publicPhoto = prefix === publicPrefix && asset.startsWith("photos/");
  if (publicPhoto && !photo && !cardPath.test(asset)) return error(404, "not_found");
  const data = await readRelease(bucket, prefix, publicPhoto);
  if (!data) return;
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
    objectKey = await routeObject(bucket, prefix, bucketId, routesHash, key, publicPhoto);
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
