import { fromPublic } from "../preview.ts";
import { eligibleListing, installLegacySnapshot, type LegacyCar, type Transfer } from "./publication.ts";

// Only the trusted GEO release producer supplies the correspondence between legacy
// public IDs and plates. Neither the extension nor an admin's browser can set this map.
type LegacyRelease = {
  generation: number;
  releaseId: string;
  expiresMs: number;
  cars: ReadonlyArray<LegacyCar>;
  retired?: readonly Transfer[];
};

export async function liveReleaseId(bucket: R2Bucket) {
  const pointer = await bucket.get("geo-public/inventory/current.json");
  if (!pointer) throw new Error("legacy_unavailable");
  const bytes = await pointer.arrayBuffer();
  const data = JSON.parse(new TextDecoder().decode(bytes));
  if (data?.version !== 1 || !data.routes || typeof data.routes !== "object" || Array.isArray(data.routes)) {
    throw new Error("invalid_release");
  }
  const sha = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(sha), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function legacyIds(bucket: R2Bucket): Promise<Set<string>> {
  const manifest = await fromPublic(bucket, "/_geo-listings.json");
  if (!manifest?.ok) throw new Error("legacy_unavailable");
  const ids: unknown = await manifest.json();
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.some((id) => typeof id !== "string" || !/^v[a-f0-9]{21}$/.test(id))
  )
    throw new Error("incomplete_release");
  const unique = new Set<string>(ids);
  if (unique.size !== ids.length) throw new Error("mismatched_release");
  return unique;
}

export async function syncLegacyRelease(db: D1Database, bucket: R2Bucket, input: LegacyRelease) {
  if (input.releaseId !== (await liveReleaseId(bucket))) throw new Error("stale_release");
  const remaining = await legacyIds(bucket);
  const expected = remaining.size;
  if (expected !== input.cars.length) throw new Error("incomplete_release");
  if (input.cars.some((row) => !remaining.delete(row.publicId))) {
    throw new Error("mismatched_release");
  }
  if (input.releaseId !== (await liveReleaseId(bucket))) throw new Error("stale_release");
  await installLegacySnapshot(
    db,
    input.generation,
    input.releaseId,
    expected,
    input.cars,
    input.expiresMs,
    input.retired,
  );
}

// Internal projection only. Revalidate on every partner read and before routing a lead.
// A missing pointer or D1 error must never fall back to a cached partner listing.
export async function checkLiveListing(db: D1Database, bucket: R2Bucket, listingId: string) {
  const releaseId = await liveReleaseId(bucket);
  return eligibleListing(db, listingId, releaseId);
}

// Dry run for the trusted publisher only. Neither a registration nor a review
// establishes that the independent ad and its inquiry recipient are ready.
type OwnerAd = {
  listingId: string;
  version: number;
  dealershipId: string;
  vehicleKey: string;
  trade: "direct";
};
type InquiryRoute = { listingId: string; version: number; dealershipId: string; contactRef: string };

export async function previewOwnerReplacements(
  db: D1Database,
  bucket: R2Bucket,
  releaseId: string,
  renderedAds: readonly OwnerAd[],
  verifiedRoutes: readonly InquiryRoute[],
) {
  if (releaseId !== await liveReleaseId(bucket)) throw new Error("stale_release");
  const ids = await legacyIds(bucket);
  const ads = new Map(renderedAds.map(row => [row.listingId, row]));
  const routes = new Map(verifiedRoutes.map(row => [row.listingId, row]));
  if (ads.size !== renderedAds.length || routes.size !== verifiedRoutes.length) throw new Error("ambiguous_owner");
  const { results } = await db.prepare(`SELECT broker_id AS brokerId, listing_id AS listingId,
      version, dealership_id AS dealershipId, vehicle_key AS vehicleKey, contact_ref AS contactRef
    FROM inventory_owner_verified WHERE release_id=?`).bind(releaseId)
    .all<InquiryRoute & { brokerId: string; vehicleKey: string }>();
  const swaps = new Map<string, string>();
  for (const row of results) {
    const ad = ads.get(row.listingId);
    const route = routes.get(row.listingId);
    if (ad?.trade !== "direct" || ad.version !== row.version || ad.vehicleKey !== row.vehicleKey ||
      ad.dealershipId !== row.dealershipId || route?.version !== row.version ||
      route.dealershipId !== row.dealershipId || route.contactRef !== row.contactRef) continue;
    if (!ids.has(row.brokerId) || swaps.has(row.brokerId)) throw new Error("mismatched_release");
    swaps.set(row.brokerId, row.listingId);
  }
  if (releaseId !== await liveReleaseId(bucket)) throw new Error("stale_release");
  return { listingIds: Array.from(ids, id => swaps.get(id) ?? id), replacements: swaps.size };
}
