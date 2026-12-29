import { onRequest as legacyListing } from "../../api/admin/listing.ts";
import { error, type Env } from "../../../src/http.ts";

export const onRequest: PagesFunction<Env, string, { actor: string }> = async context => {
  const id = new URL(context.request.url).searchParams.get("id") ?? "";
  const db = context.env.GEO_DB;
  if (!db) return error(503, "database_unavailable");
  if (/^p[a-f0-9]{21}$/.test(id) ||
      await db.prepare("SELECT 1 FROM partner_listings WHERE listing_id=?").bind(id).first()) {
    return error(404, "not_found");
  }
  return legacyListing(context);
};
