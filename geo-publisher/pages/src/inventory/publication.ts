import { plateKey } from "./commands.ts";

// Trusted release producer only. Supply the count from the completed GEO manifest, not from the input slice.
export async function installLegacySnapshot(
  db: D1Database,
  generation: number,
  releaseId: string,
  expected: number,
  plates: string[],
  expiresMs: number,
) {
  if (
    !Number.isSafeInteger(generation) ||
    generation <= 0 ||
    !/^[a-f0-9]{64}$/.test(releaseId) ||
    !Number.isSafeInteger(expiresMs) ||
    expiresMs <= Date.now() ||
    !expected ||
    expected !== plates.length
  ) {
    throw new Error("incomplete_release");
  }
  const unique = new Set(plates.map(plateKey));
  if (unique.size !== expected) throw new Error("duplicate_plate");
  const keys = [...unique];
  // One D1 transaction including all chunks. A stale generation leaves the old head in
  // place, so the final singleton INSERT fails, rolling the entire attempt back.
  const statements = [
    db.prepare("DELETE FROM inventory_legacy_head WHERE generation < ?").bind(generation),
    db.prepare("DELETE FROM inventory_legacy_plates WHERE NOT EXISTS (SELECT 1 FROM inventory_legacy_head)"),
  ];
  for (let i = 0; i < keys.length; i += 500) {
    statements.push(
      db
        .prepare(
          `INSERT INTO inventory_legacy_plates(release_id,plate_key)
      SELECT ?, value FROM json_each(?)`,
        )
        .bind(releaseId, JSON.stringify(keys.slice(i, i + 500))),
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO inventory_legacy_head(singleton,generation,release_id,expires_ms,expected_count)
    VALUES (1,?,?,?,?)`,
      )
      .bind(generation, releaseId, expiresMs, expected),
  );
  await db.batch(statements);
}

// Pass the actual GEO release at read time. Nothing can be served on unknown or stale releases.
export async function eligibleListing(db: D1Database, listingId: string, releaseId: string) {
  return db
    .prepare(
      `SELECT listing_id AS listingId, dealership_id AS dealershipId, region_code AS regionCode,
      price_manwon AS priceManwon, contact_ref AS contactRef, version, until_ms AS untilMs
    FROM inventory_public WHERE listing_id=? AND release_id=?`,
    )
    .bind(listingId, releaseId)
    .first<{
      listingId: string;
      dealershipId: string;
      regionCode: string;
      priceManwon: number;
      contactRef: string;
      version: number;
      untilMs: number;
    }>();
}
