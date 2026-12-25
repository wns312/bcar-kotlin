import { DurableObject } from "cloudflare:workers";

// Only Pages has a binding to this object. No public ingest or report route.
export default { fetch: () => new Response(null, { status: 404 }) };

const interval = 15 * 60_000;
const slot = (time: number) => Math.floor(time / interval) * 1000;
const keep = 31 * 86400_000;
type Counts = { agent: string; count: number; listings: number };
type Hit = { id: number; receivedAt: number; detail: string; page: string; listingId: string | null };

export class CrawlerLog extends DurableObject<{ ARCHIVE: R2Bucket }> {
  private sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: { ARCHIVE: R2Bucket }) {
    super(ctx, env);
    // One row update per request. Bound append cost and keep summaries separate
    // from the payload so reports never have to decode every individual hit.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS blocks (
      id INTEGER PRIMARY KEY, n INTEGER NOT NULL, latest INTEGER NOT NULL,
      counts TEXT NOT NULL, hits TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0)`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS pending ON blocks(id) WHERE archived = 0");
  }

  async record(agent: string, page: string, listingId: string | null) {
    const alarm = await this.ctx.storage.getAlarm();
    const now = Date.now();
    const start = slot(now);
    const last = this.sql.exec<{ id: number; n: number; counts: string }>(
      "SELECT id,n,counts FROM blocks WHERE id >= ? ORDER BY id DESC LIMIT 1", start).toArray()[0];
    const append = last && last.n < 256;
    const block = append ? last.id : last ? last.id + 1 : start;
    const counts: Record<string, Counts> = append ? JSON.parse(last.counts) : {};
    const row = counts[agent] ??= { agent, count: 0, listings: 0 };
    row.count++;
    if (listingId) row.listings++;
    // The block number and in-block ordinal also break ties at the same millisecond.
    const id = block * 1000 + (append ? last.n : 0) + 1;
    const hit: Hit = { id, receivedAt: now, detail: agent, page, listingId };
    this.sql.exec(`INSERT INTO blocks (id,n,latest,counts,hits) VALUES (?,1,?,?,?)
      ON CONFLICT(id) DO UPDATE SET n=n+1, latest=excluded.latest, counts=excluded.counts, hits=hits||excluded.hits`,
      block, now, JSON.stringify(counts), JSON.stringify(hit) + "\n");
    const due = (Math.floor(now / interval) + 1) * interval;
    if (alarm === null || alarm > due) await this.ctx.storage.setAlarm(due);
  }

  // The site's 1/7/30 day periods start at KST midnight, always a slot boundary.
  summary(since: number, until: number) {
    const totals = new Map<string, Counts>();
    let latest = 0;
    for (const block of this.sql.exec<{ counts: string; latest: number }>(
      "SELECT counts,latest FROM blocks WHERE id >= ? AND id < ?", slot(since), slot(until))) {
      latest = Math.max(latest, block.latest);
      for (const row of Object.values<Counts>(JSON.parse(block.counts))) {
        const total = totals.get(row.agent);
        if (!total) totals.set(row.agent, row);
        else { total.count += row.count; total.listings += row.listings; }
      }
    }
    return { latest, agents: [...totals.values()] };
  }

  log(since: number, until: number, agent: string | null, listing: string | null, before: number[], limit: number) {
    const [at, id] = before;
    const results: Hit[] = [];
    const end = Math.min(slot(until), at ? slot(at) + 1000 : Infinity);
    // Skip blocks that cannot match before transferring any raw log to JS.
    for (const { hits } of this.sql.exec<{ hits: string }>(`SELECT hits FROM blocks WHERE id >= ? AND id < ?
      AND (? IS NULL OR instr(counts, ?)) AND (? IS NULL OR instr(hits, ?)) ORDER BY id DESC`,
      slot(since), end, agent, JSON.stringify(agent), listing, JSON.stringify(listing))) {
      for (const line of hits.trimEnd().split("\n").reverse()) {
        const hit: Hit = JSON.parse(line);
        if (at !== undefined && (hit.receivedAt > at || (hit.receivedAt === at && hit.id >= id))) continue;
        if ((agent && agent !== hit.detail) || (listing && listing !== hit.listingId)) continue;
        results.push(hit);
        if (results.length === limit) return results;
      }
    }
    return results;
  }

  async alarm() {
    const now = Date.now();
    // Only closed blocks are immutable. A retry after a crash overwrites the
    // same key. Never expire local data before R2 has acknowledged the write.
    const cutoff = slot(now);
    try {
      const blocks = this.sql.exec<{ id: number; hits: string; latest: number }>(
        "SELECT id,hits,latest FROM blocks WHERE archived=0 AND id < ? ORDER BY id LIMIT 16", cutoff).toArray();
      for (const block of blocks) {
        const day = new Date(block.latest).toISOString().slice(0, 10);
        const stream = new Response(block.hits).body!.pipeThrough(new CompressionStream("gzip"));
        const bytes = await new Response(stream).arrayBuffer();
        const saved = await this.env.ARCHIVE.put(`v1/${day}/${block.id}.ndjson.gz`, bytes, {
          httpMetadata: { contentType: "application/gzip" },
        });
        if (!saved) throw new Error("Crawler archive write failed");
        this.sql.exec("UPDATE blocks SET archived=1 WHERE id=?", block.id);
      }
      this.sql.exec("DELETE FROM blocks WHERE id < ? AND archived=1", slot(now - keep));
      const next = this.sql.exec<{ id: number }>("SELECT id FROM blocks WHERE archived=0 ORDER BY id LIMIT 1").toArray()[0];
      if (next) await this.ctx.storage.setAlarm(Math.max(now + 1000, (Math.floor(next.id / 1000) + 1) * interval));
      else if (this.sql.exec("SELECT 1 FROM blocks LIMIT 1").toArray().length) {
        await this.ctx.storage.setAlarm(now + 86400_000);
      }
    } catch {
      console.error("Crawler archive pending, retrying in five minutes");
      await this.ctx.storage.setAlarm(Date.now() + 300_000);
    }
  }
}
