import { readFileSync, readdirSync } from "node:fs";

const directory = new URL("../migrations/", import.meta.url);
export const migrations = readdirSync(directory).filter(file => /^\d{4}_.*\.sql$/.test(file)).sort();

export async function migrate(database: D1Database, files = migrations) {
  for (const file of files) {
    const sql = readFileSync(new URL(file, directory), "utf8");
    // Keep trigger bodies together. Top-level statements start at column zero.
    const statements = sql.replace(/^--.*$/gm, "").trim().split(/;\s*\n(?=CREATE |DROP |ALTER |INSERT )/);
    await database.batch(statements.map(statement => database.prepare(statement)));
  }
}

export async function insertInquiry(db: D1Database, id: number, listing = "car101") {
  return db.prepare(`INSERT INTO consultations
    (id, idempotency_key, receipt, listing_id, contact, message, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'test@example.test', 'inquiry', 1, 1)`)
    .bind(id, crypto.randomUUID(), "BCAR-" + String(id).padStart(16, "0"), listing).run();
}
