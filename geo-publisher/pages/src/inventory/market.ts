import { liveReleaseId, syncLegacyRelease } from "./legacy.ts";
import type { LegacyCar, Transfer } from "./publication.ts";

const prefix = "geo-private/owner-market/";
const hash = /^[a-f0-9]{64}$/;
export const marketId = /^p[a-f0-9]{21}$/;

async function digest(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),b=>b.toString(16).padStart(2,"0")).join("");
}

// Only separately cleared images can be published. Review photos remain private.
export async function shopImage(bucket:R2Bucket, key:string) {
  if (!hash.test(key)) return null;
  const file = await bucket.get(prefix+"photos/"+key);
  if (!file || file.size>2_000_000) return null;
  const bytes = await file.arrayBuffer();
  const header = new TextDecoder().decode(bytes.slice(0,16));
  if (!header.startsWith("RIFF") || header.slice(8,15)!=="WEBPVP8" || await digest(bytes)!==key) return null;
  return bytes;
}

export type ApprovedCard = {
  listingId:string; version:number; dealershipId:string; vehicleKey:string;
  contactRef:string; photoHash:string; disclosure:string; untilMs:number;
};

// Internal publisher input only, after checking ad rights, legally required
// seller disclosures and the recipient. No browser route accepts these fields.
export async function stageShopCard(db:D1Database, bucket:R2Bucket, release:string, card:ApprovedCard) {
  if (!card || typeof card.disclosure!=="string" || typeof card.contactRef!=="string" ||
      !marketId.test(card.listingId) || !hash.test(card.vehicleKey) || !hash.test(card.photoHash) ||
      !Number.isSafeInteger(card.version) || card.version<1 || !Number.isSafeInteger(card.untilMs) ||
      card.untilMs<=Date.now() || !card.disclosure.trim() || card.disclosure.length>1000 ||
      !(await shopImage(bucket,card.photoHash)) || release!==await liveReleaseId(bucket)) throw Error("invalid_shop_card");
  const saved = await db.prepare(`INSERT INTO shop_cards
      (listing_id,version,release_id,broker_id,vehicle_key,contact_ref,photo_hash,disclosure,until_ms)
    SELECT ready.listing_id,ready.target,ready.release_id,ready.broker_id,ready.vehicle_key,ready.contact_ref,?,?,?
    FROM (
      SELECT listing_id,version,version+1 target,release_id,broker_id,dealership_id,vehicle_key,contact_ref
      FROM inventory_owner_verified
      UNION ALL
      SELECT p.listing_id,p.version,p.version,p.release_id,NULL,p.dealership_id,s.vehicle_key,p.contact_ref
      FROM inventory_public p JOIN inventory_stock s ON s.listing_id=p.listing_id
    ) ready JOIN inventory_review_vehicle v ON v.listing_id=ready.listing_id
    WHERE ready.listing_id=? AND ready.version=? AND ready.release_id=? AND ready.dealership_id=?
      AND ready.vehicle_key=? AND ready.contact_ref=? AND v.model_year IS NOT NULL
      AND v.mileage_km IS NOT NULL AND v.fuel IS NOT NULL
    ON CONFLICT(listing_id,version) DO UPDATE SET release_id=excluded.release_id,
      broker_id=excluded.broker_id,vehicle_key=excluded.vehicle_key,contact_ref=excluded.contact_ref,
      photo_hash=excluded.photo_hash,disclosure=excluded.disclosure,until_ms=excluded.until_ms
    WHERE shop_cards.broker_id IS NOT NULL AND shop_cards.release_id<>excluded.release_id
      AND NOT EXISTS(SELECT 1 FROM shop_transfers t WHERE t.listing_id=excluded.listing_id AND t.version=excluded.version)`)
    .bind(card.photoHash,card.disclosure,card.untilMs,card.listingId,card.version,release,
      card.dealershipId,card.vehicleKey,card.contactRef).run();
  if (saved.meta.changes!==1) {
    const replay=await db.prepare(`SELECT 1 FROM shop_cards WHERE listing_id=? AND release_id=? AND
      version=?+(broker_id IS NOT NULL) AND vehicle_key=? AND contact_ref=? AND photo_hash=? AND disclosure=?
      AND until_ms=? AND EXISTS (SELECT 1 FROM partner_listings WHERE listing_id=? AND dealership_id=?)`)
      .bind(card.listingId,release,card.version,card.vehicleKey,card.contactRef,card.photoHash,card.disclosure,
        card.untilMs,card.listingId,card.dealershipId).first();
    if (!replay) throw Error("shop_card_unavailable");
  }
}

// Build a complete, release-specific plan. No plate, contact, private proof or
// customer data is placed in the request. Python rechecks the final seller.
export async function prepareShopTransfers(db:D1Database, bucket:R2Bucket) {
  const releaseId = await liveReleaseId(bucket);
  const {results} = await db.prepare(`SELECT v.broker_id AS brokerId,v.listing_id AS listingId,v.version,c.photo_hash AS photo,
      min(c.until_ms,s.until_ms,b.expires_ms,h.expires_ms) AS untilMs
    FROM inventory_owner_verified v JOIN shop_cards c ON c.listing_id=v.listing_id AND c.version=v.version+1
      AND c.release_id=v.release_id AND c.broker_id=v.broker_id AND c.vehicle_key=v.vehicle_key AND c.contact_ref=v.contact_ref
    JOIN inventory_stock s ON s.listing_id=v.listing_id JOIN inventory_enabled b ON b.id=s.binding_id
    JOIN inventory_legacy_head h ON h.release_id=v.release_id
    WHERE v.release_id=? AND c.until_ms>unixepoch('subsec')*1000 ORDER BY v.listing_id`)
    .bind(releaseId).all<{brokerId:string;listingId:string;version:number;photo:string;untilMs:number}>();
  const offers = [];
  for (const {photo,...offer} of results) {
    if (await shopImage(bucket,photo)) offers.push(offer);
  }
  if (releaseId!==await liveReleaseId(bucket)) throw Error("stale_release");
  await bucket.put(prefix+"requests/"+releaseId,JSON.stringify({releaseId,offers}));
  return offers.length;
}

// Called by a trusted refresh job. Reads the sidecar the GEO release pinned,
// never a "latest" plate list from an unrelated generation.
export async function syncShopRelease(db:D1Database, bucket:R2Bucket) {
  const object = await bucket.get("geo-public/inventory/current.json");
  if (!object) throw Error("legacy_unavailable");
  const raw = await object.arrayBuffer();
  const releaseId = await digest(raw);
  const key = JSON.parse(new TextDecoder().decode(raw)).ownerInventory;
  if (typeof key!=="string" || !hash.test(key)) throw Error("missing_owner_inventory");
  if (await db.prepare("SELECT 1 FROM inventory_legacy_head WHERE release_id=? AND expires_ms>unixepoch('subsec')*1000")
    .bind(releaseId).first()) return releaseId;
  const file = await bucket.get(prefix+key);
  if (!file) throw Error("missing_owner_inventory");
  const bytes = await file.arrayBuffer();
  if (await digest(bytes)!==key) throw Error("invalid_owner_inventory");
  const data:{generation:number;cars:LegacyCar[];retired:Transfer[]} = JSON.parse(new TextDecoder().decode(bytes));
  if (!Array.isArray(data.retired) || !Array.isArray(data.cars)) throw Error("partial_owner_inventory");
  // Suwon has no per-car TTL. All consumer reads still require the exact live
  // pointer and every partner car has its own deadline.
  await syncLegacyRelease(db,bucket,{generation:data.generation,cars:data.cars,retired:data.retired,
    releaseId,expiresMs:Number.MAX_SAFE_INTEGER});
  if (releaseId!==await liveReleaseId(bucket)) throw Error("stale_release");
  return releaseId;
}
