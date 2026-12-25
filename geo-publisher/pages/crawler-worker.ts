import { DurableObject } from "cloudflare:workers";

// Only Pages has a binding to this object. No public ingest or report route.
export default { fetch: () => new Response(null, { status: 404 }) };

const interval = 15 * 60_000;
const slot = (time: number) => Math.floor(time / interval) * 1000;
const day = 86400_000;
const keep = 31 * day;
const offset = 9 * 3600_000;
const midnight = (time: number) => Math.floor((time + offset) / day) * day - offset;
const kstDate = (time: number) => new Date(time + offset).toISOString().slice(0, 10);
const indexKey = (date: string) => `reports/v1/days/${date}.json`;
const yearKey = (year: string) => `reports/v1/years/${year}.json`;
const rawKey = (block: { latest: number; id: number }) =>
  `v1/${new Date(block.latest).toISOString().slice(0, 10)}/${block.id}.ndjson.gz`;
type Block = { id: number; latest: number; agents: string[] };
type Summary = { latest: number; agents: Counts[] };
type DailyIndex = Summary & { blocks: Block[]; listings: Record<string, number[]> };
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
    this.sql.exec("CREATE TABLE IF NOT EXISTS daily(day INTEGER PRIMARY KEY, summary TEXT NOT NULL)");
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

  // Presets and custom dates start at KST midnight, always a slot boundary.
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

  private lastDay() {
    return this.sql.exec<{ day: number }>("SELECT day FROM daily ORDER BY day DESC LIMIT 1").toArray()[0]?.day;
  }

  // Never cut over until all the source files, the daily index and the annual
  // rollup have been written. Live and archive windows are always disjoint.
  private boundary() {
    const last = this.lastDay();
    return last === undefined ? 0 : Math.min(midnight(Date.now()) - 29 * day, last + day);
  }

  private async closeDay(today: number) {
    const last = this.lastDay();
    const first = this.sql.exec<{ latest: number }>(
      "SELECT latest FROM blocks WHERE id >= ? AND id < ? ORDER BY id LIMIT 1",
      last === undefined ? 0 : slot(last + day), slot(today)).toArray()[0];
    if (!first) return false;
    const date = midnight(first.latest);
    const bounds = [slot(date), slot(date + day)];
    if (this.sql.exec("SELECT 1 FROM blocks WHERE archived=0 AND id >= ? AND id < ? LIMIT 1", ...bounds).toArray().length) {
      return true;
    }

    const summary = this.summary(date, date + day);
    const blocks: Block[] = [];
    const listings: Record<string, number[]> = Object.create(null);
    for (const row of this.sql.exec<{id: number; latest: number; counts: string; hits: string}>(
      "SELECT id,latest,counts,hits FROM blocks WHERE id >= ? AND id < ? ORDER BY id DESC", ...bounds)) {
      const { id, latest } = row;
      blocks.push({ id, latest, agents: Object.keys(JSON.parse(row.counts)) });
      for (const line of row.hits.trimEnd().split("\n")) {
        const { listingId } = JSON.parse(line) as Hit;
        if (listingId) {
          const ids = listings[listingId] ??= [];
          if (ids.at(-1) !== id) ids.push(id);
        }
      }
    }
    const label = kstDate(date);
    const year = label.slice(0, 4);
    const annual: Record<string, Summary> = {};
    for (const row of this.sql.exec<{ day: number; summary: string }>(
      "SELECT day,summary FROM daily WHERE day >= ? AND day < ?", Date.parse(year + "-01-01T00:00:00+09:00"), date)) {
      annual[kstDate(row.day)] = JSON.parse(row.summary);
    }
    annual[label] = summary;
    const save = async (key: string, data: unknown) => {
      if (!await this.env.ARCHIVE.put(key, JSON.stringify(data), { httpMetadata: { contentType: "application/json" } })) {
        throw new Error("Archive index write failed");
      }
    };
    await save(indexKey(label), { ...summary, blocks, listings });
    await save(yearKey(year), annual);
    this.sql.exec("INSERT OR REPLACE INTO daily(day,summary) VALUES (?,?)", date, JSON.stringify(summary));
    return date + day < today;
  }

  private async readJson<T>(key: string): Promise<T> {
    const file = await this.env.ARCHIVE.get(key);
    if (!file) throw new Error("Archive index unavailable");
    return file.json<T>();
  }

  async report(since: number, until: number) {
    const boundary = this.boundary();
    const current = this.summary(Math.max(since, boundary), until);
    if (since >= boundary) return current;
    const totals = new Map(current.agents.map(row => [row.agent, row]));
    const dates = this.sql.exec<{ day: number }>(
      "SELECT day FROM daily WHERE day >= ? AND day < ? ORDER BY day", since, Math.min(boundary, until)).toArray();
    let annual: Record<string, Summary> = {};
    let year = "";
    for (const { day: date } of dates) {
      const label = kstDate(date);
      if (year !== label.slice(0, 4)) {
        year = label.slice(0, 4);
        annual = await this.readJson(yearKey(year));
      }
      const summary = annual[label];
      current.latest = Math.max(current.latest, summary.latest);
      for (const row of summary.agents) {
        const total = totals.get(row.agent);
        if (!total) totals.set(row.agent, row);
        else { total.count += row.count; total.listings += row.listings; }
      }
    }
    return { latest: current.latest, agents: [...totals.values()] };
  }

  async history(since: number, until: number, agent: string | null, listing: string | null, before: number[], limit: number) {
    const boundary = this.boundary();
    const hits = this.log(Math.max(since, boundary), until, agent, listing, before, limit);
    const [at, id] = before;
    const end = Math.min(boundary, until, at === undefined ? until : midnight(at) + day);
    if (hits.length >= limit || since >= end) return { hits };
    // Bound R2 calls even for sparse filters. The caller merges only D1 rows
    // newer than the next unexplored block and resumes at this exclusive cursor.
    let budget = 20;
    const dates = this.sql.exec<{ day: number }>(
      "SELECT day FROM daily WHERE day >= ? AND day < ? AND (? IS NULL OR instr(summary,?)) ORDER BY day DESC LIMIT 21",
      since, end, agent, JSON.stringify(agent)).toArray();
    for (const { day: date } of dates) {
      if (budget-- <= 0) return { hits, resume: [date + day - 1, 999999999999999] };
      const index = await this.readJson<DailyIndex>(indexKey(kstDate(date)));
      const ids = listing ? new Set(Object.hasOwn(index.listings, listing) ? index.listings[listing] : []) : null;
      for (const block of index.blocks) {
        if ((ids && !ids.has(block.id)) || (agent && !block.agents.includes(agent))) continue;
        if (at !== undefined && block.id >= slot(at) + 1000) continue;
        if (id >= 1e12 && block.id > Math.floor(id / 1000)) continue;
        if (budget-- <= 0) return { hits, resume: [block.latest, block.id * 1000 + 999] };
        const object = await this.env.ARCHIVE.get(rawKey(block));
        if (!object) throw new Error("Crawler archive missing");
        const raw = await new Response(object.body.pipeThrough(new DecompressionStream("gzip"))).text();
        for (const line of raw.trimEnd().split("\n").reverse()) {
          const hit: Hit = JSON.parse(line);
          if (at !== undefined && (hit.receivedAt > at || (hit.receivedAt === at && hit.id >= id))) continue;
          if ((agent && agent !== hit.detail) || (listing && listing !== hit.listingId)) continue;
          hits.push(hit);
          if (hits.length === limit) return { hits };
        }
      }
    }
    return { hits };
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
        const stream = new Response(block.hits).body!.pipeThrough(new CompressionStream("gzip"));
        const bytes = await new Response(stream).arrayBuffer();
        const saved = await this.env.ARCHIVE.put(rawKey(block), bytes, {
          httpMetadata: { contentType: "application/gzip" },
        });
        if (!saved) throw new Error("Crawler archive write failed");
        this.sql.exec("UPDATE blocks SET archived=1 WHERE id=?", block.id);
      }
      const pendingDay = await this.closeDay(midnight(now));
      const closed = this.lastDay();
      if (closed !== undefined) {
        this.sql.exec("DELETE FROM blocks WHERE id < ? AND archived=1", slot(Math.min(now - keep, closed + day)));
      }
      const next = this.sql.exec<{ id: number }>("SELECT id FROM blocks WHERE archived=0 ORDER BY id LIMIT 1").toArray()[0];
      if (pendingDay) await this.ctx.storage.setAlarm(now + 5000);
      else if (next) await this.ctx.storage.setAlarm(Math.max(now + 1000, (Math.floor(next.id / 1000) + 1) * interval));
      else if (this.sql.exec("SELECT 1 FROM blocks LIMIT 1").toArray().length) {
        await this.ctx.storage.setAlarm(midnight(now) + day);
      }
    } catch {
      console.error("Crawler archive pending, retrying in five minutes");
      await this.ctx.storage.setAlarm(Date.now() + 300_000);
    }
  }
}
