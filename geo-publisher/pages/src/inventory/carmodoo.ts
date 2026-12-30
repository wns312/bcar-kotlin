import { error, json, readJson, RequestError } from "../http.ts";
import { vehicleBodyLimit } from "./vehicle.ts";
import { directStock, inventoryCommand } from "./commands.ts";

type Stock = {
  listingId: string; version: number; bindingId: string; externalId: string; presentation: string;
  plate: string; state: string; priceManwon: number;
};

// The tab may have switched dealerships between review and submission. Never use
// the previous browser identity as authority, or disclose the expected agency key.
export async function carmodoo(request: Request, db: D1Database, digest: string, validity: number) {
  const configured = Number.isSafeInteger(validity) && validity > 0 && Number.isSafeInteger(Date.now() + validity);
  const scope = await db.prepare(`SELECT a.shop_name AS shopName, s.role, s.membership_id AS membershipId,
      EXISTS (SELECT 1 FROM inventory_enabled b WHERE b.dealership_id=s.dealership_id AND b.source='carmodoo') AS linked
    FROM active_partner_sessions s JOIN partner_applications a ON a.shop_id=s.dealership_id
    WHERE s.digest=? AND a.role='owner' AND a.state='active'`).bind(digest)
    .first<{ shopName: string; membershipId: string; role: string; linked: number }>();
  if (!scope) return error(403, "membership_required");
  if (request.method === "GET") return json({ ...scope, linked: !!scope.linked, configured });
  if (request.method !== "POST") return error(405, "method_not_allowed");
  const input = await readJson(request, vehicleBodyLimit);
  if (input.membershipId !== scope.membershipId) return error(403, "membership_changed");
  if (!configured) return error(503, "inventory_validity_unset");
  const preview = input.action === "preview";
  const fields = ["membershipId", "action", "ownerAgencyKey", "plate", "presentation", "externalId",
    "priceManwon", "trade", "confirmed"];
  const hasVehicle = input.action==="register" && Object.hasOwn(input,"vehicle");
  if (hasVehicle) fields.push("vehicle");
  if (!preview) fields.push("requestId", "bindingId", "listingId", "version");
  if (fields.length !== Object.keys(input).length || !fields.every(k => Object.hasOwn(input, k))) {
    return error(400, "invalid_inventory_command");
  }
  const stock = directStock(input);
  const binding = await db.prepare(`SELECT b.id, b.region_code AS regionCode
    FROM active_partner_sessions s JOIN inventory_enabled b ON b.dealership_id=s.dealership_id
    WHERE s.digest=? AND b.source='carmodoo' AND b.external_agency=?`)
    .bind(digest, stock.ownerAgencyKey).first<{ id: string; regionCode: string }>();
  if (!binding || (!preview && binding.id !== input.bindingId)) return error(409, "unverified_agency");
  const session = { kind: "partner" as const, digest };
  const { action, requestId, listingId, version } = input;
  const conflict = () => { throw new RequestError(409, "inventory_conflict"); };

  // Restrict even a preview to the session's assigned stock. No foreign matches,
  // contact details, evidence, or listing history are returned to the extension.
  const matches = await db.prepare(`SELECT l.listing_id AS listingId, l.version, l.plate_key AS plate,
      i.price_manwon AS priceManwon, i.binding_id AS bindingId, i.external_id AS externalId,
      i.presentation, i.stock_state AS state
    FROM active_partner_sessions s JOIN listing_access x
      ON x.membership_id=s.membership_id AND x.dealership_id=s.dealership_id
    JOIN partner_listings l ON l.listing_id=x.listing_id
    JOIN inventory_stock i ON i.listing_id=l.listing_id
    WHERE s.digest=? AND ((l.plate_key=? AND (l.state<>'retired' OR i.presentation=?))
      OR (i.binding_id=? AND i.external_id=?)) LIMIT 2`)
    .bind(digest, stock.plate, stock.presentation, binding.id, stock.externalId).all<Stock>();
  const row = matches.results[0];
  if (matches.results.length > 1 || (row && (row.bindingId !== binding.id || row.plate !== stock.plate ||
      row.presentation !== stock.presentation || row.externalId !== stock.externalId))) return conflict();

  if (preview) {
    if (row && !["available", "pending"].includes(row.state)) return conflict();
    return json({
      action: !row ? "register" : row.priceManwon === stock.priceManwon ? "renew" : "price",
      bindingId: binding.id, listingId: row?.listingId ?? null, version: row?.version ?? 0,
      previousPrice: row?.priceManwon ?? null,
    });
  }
  // Replays use the original command and version. Never rebuild a price edit as
  // a renewal just because the first response was lost.
  if (action === "register" && listingId === null && version === 0) {
    return json(await inventoryCommand(db, session, {
      action, requestId, ...stock, confirmed: true, bindingId: binding.id, regionCode: binding.regionCode,
      ...(hasVehicle ? {vehicle:input.vehicle} : {}),
      assignedId: scope.role === "dealer" ? scope.membershipId : null,
    }, validity));
  }
  if (!row || row.listingId !== listingId || !["pending", "available"].includes(row.state)) return conflict();
  if (action !== "renew" && action !== "price") return error(400, "invalid_inventory_command");
  if (row.version === version && (action === "renew") !== (row.priceManwon === stock.priceManwon)) return conflict();
  return json(await inventoryCommand(db, session, {
    action, requestId, listingId, version,
    ...(action === "price" ? { priceManwon: stock.priceManwon } : { confirmed: true }),
  }, validity));
}
