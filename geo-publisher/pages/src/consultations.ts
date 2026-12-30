import { shopsEnabled } from "./shops.ts";
import { marketId } from "./inventory/market.ts";
import { liveReleaseId } from "./inventory/legacy.ts";
import { customerOrigin, error, isCustomerOrigin, json, listingIdPattern, readJson, receiptPattern, uuidPattern } from "./http.ts";
import type { Env } from "./http.ts";
import { consultationVisit, saveVisit } from "./visits.ts";
import { siteAsset } from "./preview.ts";

const statuses = ["new", "in_progress", "complete"] as const;
const pageSize = 30;
const contactPattern = /^(?:[0-9+(). -]{7,40}|[^\s@]+@[^\s@]+\.[^\s@]+)$/u;

interface SavedRequest {
  receipt: string;
  listing_id: string;
  contact: string;
  message: string;
}

export async function receiveConsultation(request: Request, env: Env): Promise<Response> {
  if (env.GEO_INBOX_ENABLED !== "true" || !env.GEO_DB) return error(503, "inbox_unavailable");
  if (!isCustomerOrigin(request, env)) return error(404, "not_found");
  const key = request.headers.get("Idempotency-Key");
  const body = await readJson(request, 16384);
  const listing = body.listingId;
  const contact = typeof body.contact === "string" ? body.contact.trim() : "";
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!key || !uuidPattern.test(key) || typeof listing !== "string" || !listingIdPattern.test(listing) ||
      contact.length > 180 || !contactPattern.test(contact) ||
      (!contact.includes("@") && contact.replace(/\D/g, "").length < 7) ||
      !message || message.length > 1500 || message.includes("\0") ||
      Object.keys(body).length !== 3) return error(400, "invalid_consultation");

  const random = crypto.getRandomValues(new Uint8Array(8));
  const receipt = "BCAR-" + Array.from(random, byte => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
  const now = Date.now();
  const db = env.GEO_DB;
  const shop = marketId.test(listing);
  let release: string | undefined, version: number | undefined;
  if (shop) {
    if (!shopsEnabled(env) || new URL(request.url).origin!==customerOrigin) return error(404,"unknown_listing");
    version=Number(request.headers.get("X-Shop-Version"));
    if (!Number.isSafeInteger(version) || version<1) return error(400,"invalid_listing_version");
    release=await liveReleaseId(env.GEO_PUBLIC_BUCKET!);
  }
  const lookup = db.prepare("SELECT receipt, listing_id, contact, message FROM consultations WHERE idempotency_key = ?").bind(key);
  // Replays remain possible after the listing leaves the current catalog.
  if (!shop) {
    // A request that started on a retired broker page cannot enter the
    // Suwon inbox after a newer transfer is installed in D1.
    if (shopsEnabled(env)) release=await liveReleaseId(env.GEO_PUBLIC_BUCKET!);
    const manifest = await siteAsset(env, request.url, "/_geo-listings.json");
    if (!manifest.ok) return error(503, "inbox_unavailable");
    const approved: unknown = await manifest.json();
    if (!Array.isArray(approved)) return error(503, "inbox_unavailable");
    if (!approved.includes(listing)) {
      const existing = await lookup.first<SavedRequest>();
      return existing ? receiptResponse(existing, listing, contact, message, false) : error(400, "unknown_listing");
    }
  }
  const visit = !shop && env.GEO_EVENTS_ENABLED === "true" ? consultationVisit(request) : undefined;
  let predicate = "1";
  let guard: (string | number)[] = [];
  if (shop && release && version) {
    predicate="EXISTS (SELECT 1 FROM shop_public WHERE listing_id=? AND release_id=? AND version=?)";
    guard=[listing,release,version];
  } else if (release) {
    predicate="NOT EXISTS (SELECT 1 FROM shop_transfers WHERE broker_id=? AND source_release=?)";
    guard=[listing,release];
  }
  const results = await db.batch<SavedRequest>([
    ...(visit ? [saveVisit(db, visit, now, request)] : []),
    db.prepare(`INSERT INTO consultations (idempotency_key, receipt, listing_id, contact, message, created_at, updated_at, pending_visit, pending_step)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE ${predicate}
      ON CONFLICT(idempotency_key) DO NOTHING`)
      .bind(key, receipt, listing, contact, message, now, now, visit?.id ?? null, visit?.step ?? null, ...guard),
    lookup,
  ]).catch(caught => {
    if (caught instanceof Error && caught.message.includes("listing_unavailable")) return null;
    throw caught;
  });
  if (!results) return error(409, "listing_unavailable");
  const [insert, saved] = results.slice(-2);
  const row = saved.results[0];
  if (!row && release) return error(409,"listing_unavailable");
  if (!row) throw new Error("Consultation insert did not produce a row");
  return receiptResponse(row, listing, contact, message, Boolean(insert.meta.changes));
}

function receiptResponse(row: SavedRequest, listing: string, contact: string, message: string, inserted: boolean): Response {
  if (row.listing_id !== listing || row.contact !== contact || row.message !== message) {
    return error(409, "idempotency_conflict");
  }
  return json({ receipt: row.receipt }, inserted ? 201 : 200);
}

export async function listConsultations(request: Request, db: D1Database): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const status = query.get("status");
  const cursor = query.get("before");
  const before = cursor === null ? null : Number(cursor);
  if ((status !== null && !statuses.some(allowed => allowed === status)) ||
      (before !== null && (!Number.isSafeInteger(before) || before < 1))) {
    return error(400, "invalid_filter");
  }
  const filters: string[] = [];
  const bindings: (string | number)[] = [];
  if (status !== null) {
    filters.push("status = ?");
    bindings.push(status);
  }
  if (before !== null) {
    filters.push("id < ?");
    bindings.push(before);
  }
  const where = filters.length ? "WHERE " + filters.join(" AND ") : "";
  const { results } = await db.prepare(`SELECT id, receipt, listing_id AS listingId, contact, message, status,
    version, created_at AS createdAt, updated_at AS updatedAt
    FROM legacy_consultations ${where} ORDER BY id DESC LIMIT ?`).bind(...bindings, pageSize + 1).all<{ id: number }>();
  const consultations = results.slice(0, pageSize);
  return json({ consultations, next: results.length > pageSize ? consultations.at(-1)?.id : null });
}

export async function updateConsultation(request: Request, db: D1Database, actor: string, receipt: string): Promise<Response> {
  if (!receiptPattern.test(receipt)) return error(404, "not_found");
  const { status, version } = await readJson(request, 512);
  if (!statuses.some(allowed => allowed === status) || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    return error(400, "invalid_status");
  }
  const [updated, existing] = await db.batch<{ status: string; version: number; updatedAt: number }>([
    db.prepare(`UPDATE consultations
      SET status = ?, version = version + 1, updated_at = ?, updated_by = ?
      WHERE receipt = ? AND version = ? AND status <> ?
        AND NOT EXISTS (SELECT 1 FROM consultation_scope WHERE consultation_id=consultations.id)`).bind(status, Date.now(), actor, receipt, version, status),
    db.prepare("SELECT status, version, updated_at AS updatedAt FROM legacy_consultations WHERE receipt = ?").bind(receipt),
  ]);
  const row = existing.results[0];
  if (!row) return error(404, "not_found");
  if (updated.meta.changes || row.status === status) return json(row);
  return error(409, "status_changed");
}
