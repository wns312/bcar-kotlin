import { adminOrigin, customerOrigin, error, listingIdPattern, RequestError } from "./http.ts";
import { loadMargins, priceResponse } from "./margins.ts";
import { photoResponse } from "./preview.ts";

const prefix = "geo-public/inventory/";
const fingerprint = /^[a-f0-9]{64}$/;
type Partitions = Record<string, string>;
type Release = {
  version: number;
  routes: Partitions;
  entrypoints?: Partitions;
  history?: { since: number; partitions: Partitions };
};

async function object(bucket: R2Bucket, key: string) {
  if (!fingerprint.test(key)) throw new RequestError(503, "invalid_listing_index");
  const file = await bucket.get(prefix + "objects/" + key);
  if (!file) throw new RequestError(503, "missing_listing_file");
  return file;
}

async function resolveListing(bucket: R2Bucket, id: string, at?: number) {
  const pointer = await bucket.get(prefix + "current.json");
  if (!pointer) throw new RequestError(503, "inventory_unavailable");
  const release = await pointer.json<Release>();
  if (release.version !== 1) throw new RequestError(503, "inventory_unavailable");
  const path = "cars/" + id + "/index.html";
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(path));
  const part = new Uint8Array(hash)[0].toString(16).padStart(2, "0");
  const active = release.routes[part];
  const archive = release.history?.partitions[part];
  const [routes, history] = await Promise.all([
    active ? (await object(bucket, active)).json<Partitions>() : undefined,
    archive ? (await object(bucket, archive)).json<Record<string, [number, string][]>>() : undefined,
  ]);
  const live = release.entrypoints?.[path] ?? routes?.[path];
  // Each entry is the exclusive end time and existing R2 key of a prior version.
  const versions = history?.[id] ?? [];
  const past = (at !== undefined ? versions.find(([until]) => at < until) : undefined)
    ?? (live ? undefined : versions.at(-1));
  const key = past?.[1] ?? live;
  if (!key) return;
  const time = past ? Math.min(at ?? past[0] - 1, past[0] - 1) : at;
  const early = at !== undefined && (!release.history || at < release.history.since);
  return { key, time, early, path, active: !!live, past: !!past };
}

const headers = {
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

const style = `<style>
.archive-head{background:#152638;color:white;padding:18px 0;font:15px/1.6 sans-serif}
.archive-head .wrap{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.archive-head b{background:#dcfce7;color:#14532d;padding:3px 10px;border-radius:6px}
.archive-head b.closed{background:#fef3c7;color:#78350f}
.archive-head span{color:#dae3ed}
.archive-head a{color:white;text-decoration:underline;margin-left:auto}
.detail-visual{min-width:0}.archive-strip{display:flex;overflow:auto;scroll-snap-type:x mandatory;gap:10px;border-radius:14px}
.archive-strip a{flex:0 0 100%;scroll-snap-align:start}.archive-strip img{display:block;width:100%;aspect-ratio:4/3;object-fit:contain;background:#101827}
.archive-hint{font-size:14px;line-height:1.7;margin-top:12px;color:#475569}
</style>`;

const kst = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul" });

export async function listingHistory(request: Request, bucket: R2Bucket) {
  const url = new URL(request.url);
  const id = url.searchParams.get("id") ?? "";
  const at = url.searchParams.has("at") ? Number(url.searchParams.get("at")) : undefined;
  if (!listingIdPattern.test(id) || (at !== undefined && (!Number.isSafeInteger(at) || at < 1 || at > 8640000000000000))) {
    return error(400, "invalid_listing");
  }
  const entry = await resolveListing(bucket, id, at);
  if (!entry) return new Response('<!doctype html><html lang="ko"><meta charset="utf-8"><title>매물 정보 없음</title><p>조회할 수 있는 매물 정보가 없습니다. 보관 시작 전에 공개가 종료된 매물은 기록에 매물번호만 남을 수 있습니다.</p></html>', {status:404, headers});
  const html = await (await object(bucket, entry.key)).text();
  // Only the approved photos actually referenced by this exact document are accessible.
  const photos = [...new Set([...html.matchAll(/<img\s[^>]*?\s(?:data-)?src="(?:\.\.\/\.\.\/|\/)photos\/([a-f0-9]{64}\.(?:jpg|png|webp))"/g)].map(m => m[1]))];
  const index = url.searchParams.get("photo");
  if (index !== null) {
    const photo = /^(0|[1-9]\d{0,4})$/.test(index) && /^([a-f0-9]{64})\.(jpg|png|webp)$/.exec(photos[Number(index)] ?? "");
    if (!photo) return error(404, "not_found");
    const image = await photoResponse(bucket, photo, false);
    image.headers.set("Cross-Origin-Resource-Policy", "same-origin");
    return image;
  }
  const bands = (await loadMargins(bucket, entry.time)).bands;
  const priced = await priceResponse(new Response(html, {headers}), entry.path, bands);
  const status = entry.active ? '<b>현재 공개 중</b>' : '<b class="closed">공개 종료</b>';
  const note = entry.early ? '이력 보관 전 기록입니다. 최초 보관 정보로 표시해 당시와 다를 수 있습니다.'
    : entry.time !== undefined ? kst.format(entry.time) + ' 기준' : '현재 공개 정보';
  const site = url.origin === adminOrigin ? customerOrigin : "";
  const live = entry.active ? '<a href="' + site + '/cars/' + id + '/">현재 공개 페이지 보기</a>' : '';
  const banner = '<header class="archive-head"><div class="wrap"><strong>관리자용 매물 정보</strong>' + status + '<span>' + note + '</span>' + live + '</div></header>';
  const links = photos.map((_, i) => {
    const src = url.pathname + '?id=' + id + '&amp;at=' + (entry.time ?? Date.now()) + '&amp;photo=' + i;
    return '<a href="' + src + '" target="_blank" rel="noopener"><img src="' + src + '" alt="차량 사진 ' + (i + 1) + '" loading="lazy"></a>';
  });
  const gallery = links.length ? '<div class="archive-strip">' + links.join('') + '</div><p class="archive-hint">사진 ' + links.length + '장 · 좌우로 넘기거나 사진을 눌러 크게 볼 수 있습니다.</p>' : '<p>보관된 사진이 없습니다.</p>';
  // Preserve the publisher's escaped vehicle facts and options. The admin view
  // has no public tracking script, purchase actions, forms or report frames.
  return new HTMLRewriter()
    .on("script,dialog,footer,.skip,.breadcrumbs,.back-link,.favorite,.detail-consult,.options-toggle,.inspection-report,[data-consult],link[rel=canonical]", {element(el) { el.remove(); }})
    .on("head", {element(el) { el.append(style, {html:true}); }})
    .on("link[rel=stylesheet]", {element(el) { el.setAttribute("href", "/styles.css"); }})
    .on('meta[name="robots"]', {element(el) { el.setAttribute("content","noindex,nofollow"); }})
    .on(".site-header", {element(el) { el.replace(banner, {html:true}); }})
    // Archive CSP blocks frames. Use only the immutable disclosure pinned in this detail.
    .on("iframe.trade-info", {async element(el) {
      const key = /^\.\.\/\.\.\/cars\/disclosures\/([a-f0-9]{64})\.html$/.exec(el.getAttribute("src") ?? "")?.[1];
      const document = key ? await (await object(bucket, key)).text() : "";
      const rows = document.match(/<dl>.*?<\/dl>/s)?.[0];
      if (rows) el.replace(rows, {html:true});
      else el.replace("보관된 매매 정보를 확인할 수 없습니다.");
    }})
    .on(".detail-visual", {element(el) { el.setInnerContent(gallery, {html:true}); }})
    .transform(priced);
}
