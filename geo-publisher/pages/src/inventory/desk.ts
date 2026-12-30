import { RequestError } from "../http.ts";
import { actor, inventoryFailure, type Session } from "./commands.ts";
import { liveReleaseId } from "./legacy.ts";

function invalid(): never { throw new RequestError(400,"invalid_inventory_query"); }
const key = /^[A-Za-z0-9_-][A-Za-z0-9._:-]{0,95}$/;

export async function releasePointer(bucket?: R2Bucket) {
  if (!bucket) return null;
  return liveReleaseId(bucket).catch(() => null);
}

// No contact routes, reviewer notes, proof IDs or verified vehicle keys in the portal.
export async function inventoryDesk(db: D1Database, session: Session, params: URLSearchParams,
  validityMs: number, bucket?: R2Bucket) {
  const admin = session.kind === "reviewer";
  const who = actor(session);
  const detail = params.get("view")==="vehicle";
  const listing = params.get("listing") || "";
  if (detail && !/^p[a-f0-9]{21}$/.test(listing)) invalid();
  const allowed = detail ? ["view","listing"] : ["view","after","plate","filter",...(admin ? ["shop"] : [])];
  for (const name of params.keys()) {
    if (params.getAll(name).length !== 1 || !allowed.includes(name)) invalid();
  }
  const after = params.get("after") || "";
  const shop = params.get("shop") || "";
  const plate = (params.get("plate") || "").replace(/\s/g,"");
  const filter = params.get("filter") || "all";
  if (after && !/^p[a-f0-9]{21}$/.test(after) || shop && !key.test(shop) ||
    plate && !/^[가-힣0-9]{1,12}$/u.test(plate)) invalid();
  const now = Date.now();
  const pointer = await releasePointer(bucket);
  const due = now + 86400000;
  // Scope both totals and rows before any filtering. A dealership parameter
  // is only a reviewer filter. It can never be used as a partner identity.
  const visible = `WITH rows AS (
    SELECT l.listing_id AS listingId,l.version,l.plate_key AS plate,l.dealership_id AS dealershipId,
      coalesce(o.shop_name,l.dealership_id) AS shopName,l.region_code AS regionCode,
      l.assigned_id AS assignedId,d.applicant AS dealerName,s.price_manwon AS priceManwon,
      s.presentation,s.external_id AS externalId,s.confirmed_ms AS confirmedMs,s.until_ms AS untilMs,
      v.model_name AS modelName,v.model_year AS modelYear,v.mileage_km AS mileageKm,
      v.fuel,v.photo IS NOT NULL AS hasPhoto,s.trade,
      b.source,${admin ? `b.external_agency AS agency,c.broker_id AS brokerId,c.release_id AS sourceRelease,
      verified.listing_id IS NOT NULL AS ownerReviewed,` : ""}
      CASE WHEN s.stock_state='blocked' THEN (
        SELECT reason FROM inventory_activity WHERE listing_id=l.listing_id AND action IN ('reject','block','unblock')
        ORDER BY anchor DESC,step DESC LIMIT 1) END AS reason,
      CASE WHEN s.stock_state='reserved' AND (SELECT action FROM inventory_activity
        WHERE listing_id=l.listing_id AND action IN ('pause','reserve')
        ORDER BY anchor DESC,step DESC LIMIT 1)='pause' THEN 'paused' ELSE s.stock_state END AS state,
      s.stock_state NOT IN ('sold','returned','withdrawn') AS live,
      p.listing_id IS NOT NULL AND h.singleton IS NOT NULL AS eligible,
      CASE WHEN h.singleton IS NULL THEN 'unknown' WHEN dup.plate_key IS NOT NULL THEN 'duplicate' ELSE 'clear' END AS legacy,
      CASE WHEN enabled.id IS NULL OR enabled.region_code<>l.region_code THEN 'binding'
        WHEN l.assigned_id IS NOT NULL AND m.id IS NULL THEN 'dealer'
        WHEN s.until_ms<=? THEN 'expired'
        WHEN h.singleton IS NULL THEN 'snapshot'
        WHEN dup.plate_key IS NOT NULL THEN 'duplicate'
        ELSE NULL END AS issue
    FROM (${who.sql}) a JOIN partner_listings l ON a.dealership_id IS NULL OR a.dealership_id=l.dealership_id
    JOIN inventory_stock s ON s.listing_id=l.listing_id
    JOIN inventory_bindings b ON b.id=s.binding_id
    LEFT JOIN inventory_review_vehicle v ON v.listing_id=l.listing_id
    LEFT JOIN inventory_enabled enabled ON enabled.id=b.id
    LEFT JOIN partner_applications o ON o.shop_id=l.dealership_id AND o.role='owner'
    LEFT JOIN active_memberships m ON m.id=l.assigned_id AND m.dealership_id=l.dealership_id
    LEFT JOIN partner_applications d ON d.id=m.id
    LEFT JOIN inventory_legacy_head h ON h.singleton=1 AND h.release_id=? AND h.expires_ms>unixepoch('subsec')*1000
    LEFT JOIN inventory_legacy_plates dup ON dup.release_id=h.release_id AND dup.plate_key=l.plate_key
    ${admin ? `LEFT JOIN inventory_owner_candidates c ON c.listing_id=l.listing_id AND c.release_id=h.release_id
    LEFT JOIN inventory_owner_verified verified ON verified.listing_id=c.listing_id AND verified.release_id=c.release_id` : ""}
    LEFT JOIN inventory_public p ON p.listing_id=l.listing_id AND p.release_id=h.release_id
    WHERE (a.dealership_id IS NULL OR EXISTS (SELECT 1 FROM listing_access x
      WHERE x.membership_id=a.id AND x.dealership_id=a.dealership_id AND x.listing_id=l.listing_id))
      AND (?='' OR l.dealership_id=?) AND instr(l.plate_key,?)>0
  )`;
  const filters: Record<string,string> = {
    all:"1", pending:"state='pending'", eligible:"eligible", reserved:"state='reserved'",
    held:"state IN ('blocked','paused')", sold:"state='sold'", closed:"state IN ('withdrawn','returned')",
    expiry:`live AND untilMs<=${due}`, issues:"live AND (issue IS NOT NULL OR state='blocked')",
  };
  if (!Object.hasOwn(filters,filter)) invalid();
  const args = [now,...who.args,pointer,shop,shop,plate];
  if (detail) {
    const row = await db.prepare(visible + " SELECT * FROM rows WHERE listingId=?")
      .bind(...args,listing).first().catch(inventoryFailure);
    if (!row) throw new RequestError(404,"inventory_not_found");
    return {row,now};
  }
  const counts = Object.entries(filters).map(([k,condition]) => `COUNT(*) FILTER (WHERE ${condition}) AS "${k}"`);
  const auth = db.prepare(`SELECT EXISTS (SELECT 1 FROM inventory_enabled b
      WHERE b.dealership_id=a.dealership_id AND b.source='carmodoo') AS linked
    FROM (${who.sql}) a`).bind(...who.args);
  const aggregate = db.prepare(visible + " SELECT " + counts.join(",") + " FROM rows").bind(...args);
  const page = db.prepare(visible + ` SELECT * FROM rows WHERE listingId>? AND (${filters[filter]})
    ORDER BY listingId LIMIT 31`).bind(...args,after);
  const people = admin
    ? db.prepare(`SELECT a.shop_id AS id,a.shop_name AS name,a.state,a.region
       FROM partner_applications a WHERE a.role='owner' AND a.state IN ('active','suspended')
       AND EXISTS (${who.sql}) ORDER BY a.shop_name,a.id`).bind(...who.args)
    : db.prepare(`SELECT m.id,a.applicant AS name FROM active_partner_sessions s
       JOIN active_memberships m ON m.dealership_id=s.dealership_id AND m.role='dealer'
       JOIN partner_applications a ON a.id=m.id AND a.state='active'
       WHERE s.digest=? AND s.can_manage ORDER BY a.applicant,m.id`).bind(session.digest);
  const links = admin ? db.prepare(`SELECT id,dealership_id AS shopId,external_agency AS agency,expires_ms AS expiresMs
    FROM inventory_bindings WHERE source='carmodoo' AND revoked_ms IS NULL AND dealership_id=?
      AND EXISTS (${who.sql}) ORDER BY expires_ms DESC`).bind(shop,...who.args) : null;
  const [check, totals, list, options, bindings] = await db.batch<Record<string,unknown>>(
    [auth,aggregate,page,people,...(links ? [links] : [])]).catch(inventoryFailure);
  if (!check.results.length) throw new RequestError(403,"inventory_denied");
  return { counts:totals.results[0], rows:list.results.slice(0,30),
    next:list.results.length>30 ? list.results[29].listingId : null,
    options:options.results, bindings:bindings?.results, now, linked:admin ? undefined : !!check.results[0].linked,
    canRenew: Number.isSafeInteger(validityMs) && validityMs>0 && Number.isSafeInteger(now+validityMs) };
}


// Photo URLs carry no grant. Bind every read to the current version and the
// same reviewer or dealership/assignment scope as the desk.
export async function inventoryPhoto(db:D1Database, session:Session, params:URLSearchParams) {
  const id = params.get("photo") || "";
  const version = params.get("version") || "";
  if (params.size!==2 || !/^p[a-f0-9]{21}$/.test(id) || !/^[1-9]\d{0,14}$/.test(version)) invalid();
  const who = actor(session);
  const bytes = await db.prepare(`SELECT v.photo FROM (${who.sql}) a
    JOIN partner_listings l ON l.listing_id=? AND l.version=?
    JOIN inventory_review_vehicle v ON v.listing_id=l.listing_id
    WHERE a.dealership_id IS NULL OR EXISTS (SELECT 1 FROM listing_access x
      WHERE x.membership_id=a.id AND x.dealership_id=a.dealership_id AND x.listing_id=l.listing_id)`)
    .bind(...who.args,id,Number(version)).first<number[]>("photo").catch(inventoryFailure);
  if (!bytes) throw new RequestError(404,"inventory_not_found");
  return new Response(new Uint8Array(bytes),{headers:{
    "Content-Type":"image/jpeg", "Cache-Control":"private, no-store",
    "X-Content-Type-Options":"nosniff", "Cross-Origin-Resource-Policy":"same-origin",
    "Content-Security-Policy":"default-src 'none'; sandbox", "X-Robots-Tag":"noindex, nofollow",
  }});
}
