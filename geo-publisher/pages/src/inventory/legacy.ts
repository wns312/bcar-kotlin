import { fromPublic } from "../preview.ts";
import { eligibleListing, installLegacySnapshot } from "./publication.ts";

// Only the trusted GEO release producer supplies the correspondence between legacy
// public IDs and plates. Neither the extension nor an admin's browser can set this map.
type LegacyRelease = {
  generation: number;
  releaseId: string;
  expiresMs: number;
  cars: ReadonlyArray<{ publicId: string; carNumber: string }>;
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

export async function syncLegacyRelease(db: D1Database, bucket: R2Bucket, input: LegacyRelease) {
  if (input.releaseId !== (await liveReleaseId(bucket))) throw new Error("stale_release");
  const manifest = await fromPublic(bucket, "/_geo-listings.json");
  if (!manifest?.ok) throw new Error("legacy_unavailable");
  const ids: unknown = await manifest.json();
  if (
    !Array.isArray(ids) ||
    ids.length !== input.cars.length ||
    ids.length === 0 ||
    ids.some((id) => typeof id !== "string" || !/^v[a-f0-9]{21}$/.test(id))
  )
    throw new Error("incomplete_release");
  const remaining = new Set(ids);
  if (remaining.size !== ids.length || input.cars.some((row) => !remaining.delete(row.publicId))) {
    throw new Error("mismatched_release");
  }
  if (input.releaseId !== (await liveReleaseId(bucket))) throw new Error("stale_release");
  await installLegacySnapshot(
    db,
    input.generation,
    input.releaseId,
    ids.length,
    input.cars.map((row) => row.carNumber),
    input.expiresMs,
  );
}

// Internal projection only. Revalidate on every partner read and before routing a lead.
// A missing pointer or D1 error must never fall back to a cached partner listing.
export async function checkLiveListing(db: D1Database, bucket: R2Bucket, listingId: string) {
  const releaseId = await liveReleaseId(bucket);
  return eligibleListing(db, listingId, releaseId);
}
