import policy from "./price-policy.json" with { type: "json" };
import { error, json, readJson, RequestError } from "./http.ts";

const key = "geo-public/margins.json";

// Mirror UploadPolicy and CarCategory. Unknown companies use the domestic column.
export const defaults = policy.bands;
type Bands = typeof defaults;
const importedCompanies = new Set(policy.imported);

function valid(value: unknown): value is Bands {
  return Array.isArray(value) && value.length === defaults.length && value.every((band, i) =>
    band && typeof band === "object" && Object.keys(band).length === 3 &&
    [band.domestic, band.imported, band.maxPrice].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 2147483647) &&
    band.maxPrice > (i ? value[i - 1].maxPrice : 0));
}

export function sellingPrice(price: number, name: string, bands: Bands): number {
  if (!Number.isSafeInteger(price) || price <= 0 || price > 2147483647 || !name) throw new RequestError(503, "invalid_price");
  const band = bands.find(row => price <= row.maxPrice);
  // The publisher prefixes both the search keywords and catalog name with the manufacturer.
  const company = name.split(" ", 1)[0];
  return band ? price + (importedCompanies.has(company) ? band.imported : band.domestic) : price;
}

type PriorBands = { until: number; bands: Bands };

async function readSettings(bucket: R2Bucket) {
  const object = await bucket.get(key);
  if (!object) return { bands: defaults, editVersion: null, prior: [] as PriorBands[] };
  const data = await object.json<{ version: number; bands: unknown; prior?: PriorBands[] }>();
  const prior = data.prior ?? [];
  if (data.version !== 1 || !valid(data.bands) || !Array.isArray(prior) ||
      !prior.every(entry => Number.isSafeInteger(entry.until) && valid(entry.bands))) {
    throw new RequestError(503, "invalid_margins");
  }
  return { bands: data.bands, editVersion: object.httpEtag, prior };
}

export async function loadMargins(bucket: R2Bucket, at?: number) {
  const { bands, editVersion, prior } = await readSettings(bucket);
  const past = at === undefined ? undefined : prior.find(entry => at < entry.until);
  return { bands: past?.bands ?? bands, editVersion };
}

export async function saveMargins(request: Request, bucket: R2Bucket, actor: string) {
  const { bands, editVersion } = await readJson(request, 2048);
  if (!valid(bands)) return error(400, "invalid_margins");
  const current = await readSettings(bucket);
  if (editVersion !== current.editVersion) return error(409, "margins_changed");
  const updatedAt = Date.now();
  const prior = current.prior;
  if (bands.some((b, i) => b.maxPrice !== current.bands[i].maxPrice ||
      b.domestic !== current.bands[i].domestic || b.imported !== current.bands[i].imported)) {
    prior.push({ until: updatedAt, bands: current.bands });
  }
  const saved = await bucket.put(key, JSON.stringify({ version: 1, bands, prior, updatedAt, updatedBy: actor }), {
    onlyIf: new Headers(current.editVersion ? { "If-Match": current.editVersion } : { "If-None-Match": "*" }),
    httpMetadata: { contentType: "application/json", cacheControl: "no-store" },
  });
  return saved ? json({ bands, editVersion: saved.httpEtag }) : error(409, "margins_changed");
}

const number = new Intl.NumberFormat("ko-KR");

// R2 holds the original price. Only customer-facing responses are transformed.
export async function priceResponse(response: Response, path: string, bands: Bands, editVersion: string | null = null): Promise<Response> {
  if (path.endsWith(".json")) {
    const rows = await response.json<{ name: string; price: number }[]>();
    for (const row of rows) row.price = sellingPrice(row.price, row.name, bands);
    return json(rows);
  }

  const detail = path.startsWith("cars/") && path !== "cars/index.html";
  let price = 0;
  let schema = "";
  let expected = 0;
  let displayed = 0;
  const rewriter = new HTMLRewriter();
  if (detail) {
    // JSON-LD precedes the summary. Text chunks can split a number or a brand.
    rewriter.on('script[type="application/ld+json"]', {
      text(chunk) {
        schema += chunk.text;
        if (!chunk.lastInTextNode) {
          chunk.remove();
          return;
        }
        const product = JSON.parse(schema);
        if (product.offers.priceCurrency !== "KRW") throw new Error("Invalid currency");
        price = sellingPrice(product.offers.price / 10000, product.brand.name, bands);
        product.offers.price = price * 10000;
        chunk.replace(JSON.stringify(product).replaceAll("<", "\\u003c"), { html: true });
        expected++;
      },
    });
  } else {
    // Never pair old eligibility decisions with newly edited customer prices.
    let stale = false;
    rewriter.on("body[data-margin-version]", {
      element(body) {
        stale = body.getAttribute("data-margin-version") !== (editVersion?.replaceAll('"', "") ?? "default");
        body.removeAttribute("data-margin-version");
      },
    }).on("[data-price-bound]", {
      element(element) {
        if (stale) element.remove();
      },
    });
    rewriter.on("article.card", {
      element(card) {
        price = sellingPrice(Number(card.getAttribute("data-price")), card.getAttribute("data-keywords") ?? "", bands);
        card.setAttribute("data-price", String(price));
        expected++;
      },
    });
  }
  rewriter.on(detail ? ".detail-price" : "article.card .price", {
    element(label) {
      if (!price) throw new Error("Missing listing price");
      label.setInnerContent(number.format(price) + "<small>만 원</small>", { html: true });
      displayed++;
      price = 0;
    },
  });
  // Validate the whole small HTML document before returning any bytes.
  const html = await rewriter.transform(response).arrayBuffer();
  if (expected !== displayed || (detail && expected !== 1)) throw new RequestError(503, "invalid_price");
  return new Response(html, { headers: response.headers });
}
