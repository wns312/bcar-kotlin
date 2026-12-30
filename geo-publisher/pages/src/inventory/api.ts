import { error, json, readJson, RequestError, serve } from "../http.ts";
import { inventoryDesk, inventoryPhoto, releasePointer } from "./desk.ts";
import { vehicleBodyLimit } from "./vehicle.ts";
import { decideStock, inventoryCommand, inventoryHistory, listInventory, manageBinding, reviewOwner } from "./commands.ts";
import type { Session } from "./commands.ts";

// Only the trusted admin/partner middleware supplies the principal and expiry policy.
export function handleInventory(request: Request, db: D1Database, session: Session | null, validityMs: number, bucket?: R2Bucket) {
  return serve(async () => {
    if (!session) return error(401, "inventory_login_required");
    if (request.method === "GET") {
      const params = new URL(request.url).searchParams;
      if (params.get("view") === "desk" || params.get("view") === "vehicle") return json(await inventoryDesk(db, session, params, validityMs, bucket));
      if (params.has("photo")) return inventoryPhoto(db,session,params);
      const history = params.get("history");
      const allowed = history === null ? ["after"] : ["history", "before"];
      for (const name of params.keys()) {
        if (!allowed.includes(name) || params.getAll(name).length !== 1) return error(400, "invalid_inventory_query");
      }
      if (history !== null) return json(await inventoryHistory(db, session, history, params.get("before") ?? ""));
      return json(await listInventory(db, session, params.get("after") ?? ""));
    }
    if (request.method !== "POST") return error(405, "method_not_allowed");
    const body = await readJson(request, vehicleBodyLimit);
    if (
      typeof body.action === "string" &&
      ["import", "register", "renew"].includes(body.action) &&
      (!Number.isSafeInteger(validityMs) || validityMs < 1 || !Number.isSafeInteger(Date.now() + validityMs))
    ) {
      return error(503, "inventory_validity_unset");
    }
    if (body.action === "bind" || body.action === "revoke") return json(await manageBinding(db, session, body));
    if (body.action === "vehicle" || body.action === "assign" || body.action === "reject" || body.action === "pause") return json(await decideStock(db, session, body));
    if (body.action === "reviewOwner") {
      if (session.kind !== "reviewer") return error(403, "inventory_denied");
      return json(await reviewOwner(db, session, body, await releasePointer(bucket)));
    }
    if (body.action === "approve" && session.kind === "reviewer") {
      const pointer = await releasePointer(bucket);
      if (!pointer) return error(409, "inventory_snapshot_required");
      return json(await inventoryCommand(db, session, body, validityMs, pointer));
    }
    if (body.action !== "import") return json(await inventoryCommand(db, session, body, validityMs));
    if (
      session.kind !== "partner" ||
      Object.keys(body).length !== 2 ||
      !Array.isArray(body.rows) ||
      !body.rows.length ||
      body.rows.length > 20
    ) {
      return error(400, "invalid_inventory_import");
    }
    // No implicit deletes. A dropped response can be replayed using the same per-row IDs.
    const results = [];
    for (const [index, row] of body.rows.entries()) {
      if (!row || typeof row !== "object" || Array.isArray(row) || row.action !== "register") {
        results.push({ index, error: "invalid_registration" });
        continue;
      }
      try {
        results.push({ index, ...(await inventoryCommand(db, session, row, validityMs)) });
      } catch (err) {
        if (!(err instanceof RequestError) || err.status >= 500) throw err;
        results.push({ index, error: err.code });
      }
    }
    return json({ results });
  });
}
