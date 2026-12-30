import { plateKey } from "./commands.ts";

export type LegacyCar = {
  publicId: string;
  carNumber: string;
  broker?: { owner: string; presentation: string };
};

export type Transfer = {
  listingId: string; brokerId: string; sourceRelease: string;
  plate: string; presentation: string; version: number;
};

function legacyRow(row: string | LegacyCar) {
  const plate = plateKey(typeof row === "string" ? row : row.carNumber);
  if (typeof row === "string" || row.broker === undefined) return [plate];
  const { owner, presentation } = row.broker;
  if (typeof row.publicId !== "string" || !/^v[a-f0-9]{21}$/.test(row.publicId) ||
      typeof owner !== "string" || !owner.trim() || owner.length > 100 ||
      typeof presentation !== "string" || !/^(?=.*[0-9])[가-힣A-Za-z0-9-]{1,48}$/u.test(presentation)) {
    throw new Error("invalid_broker");
  }
  return [plate, row.publicId, owner.normalize("NFC").trim(), presentation];
}

// Trusted release producer only. Supply the count from the completed GEO manifest, not from the input slice.
export async function installLegacySnapshot(
  db: D1Database,
  generation: number,
  releaseId: string,
  expected: number,
  plates: ReadonlyArray<string | LegacyCar>,
  expiresMs: number,
  retired: readonly Transfer[] = [],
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
  const keys = plates.map(legacyRow);
  const unique = new Set(keys.map(row => row[0]));
  if (unique.size !== expected) throw new Error("duplicate_plate");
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
          `INSERT INTO inventory_legacy_plates(release_id,plate_key,broker_id,broker_owner,broker_presentation)
      SELECT ?, value->>0, value->>1, value->>2, value->>3 FROM json_each(?)`,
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
  for (let i = 0; i < retired.length; i += 200) {
    statements.push(db.prepare(`INSERT INTO shop_transfers(listing_id,broker_id,plate_key,presentation,source_release,version)
      SELECT value->>'listingId',value->>'brokerId',value->>'plate',value->>'presentation',value->>'sourceRelease',
        (value->>'version')+1 FROM json_each(?) WHERE 1 ON CONFLICT(listing_id) DO NOTHING`)
      .bind(JSON.stringify(retired.slice(i,i+200))));
  }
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
