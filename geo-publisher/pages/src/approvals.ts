import { fromPublic } from "./preview.ts";
import defaultBusiness from "./business.json" with { type: "json" };
import { error, json, readJson } from "./http.ts";
import { loadMargins, sellingPrice } from "./margins.ts";

const reviewPrefix = "geo-public/review";
const reviewPointer = "geo-preview/inventory/current.json";
const approvalsKey = "geo-public/approvals.json";
const publicPointer = "geo-public/inventory/current.json";
const sourcePattern = /^(?:thebestcar|carmodoo:[a-z0-9-]+)$/;
const hashPattern = /^[a-f0-9]{64}$/;
const idPattern = /^v[a-f0-9]{21}$/;

interface Candidate {
  id: string;
  name: string;
  priceManwon: number;
  photos: string[];
}

interface ReviewPointer {
  version: number;
  groups: Record<string, { revision: string; count: number }>;
}

interface ReviewGroup {
  source: string;
  count: number;
  pages: string[];
}

interface Approval {
  photos: string[];
  source?: string;
  inspection?: unknown;
}

interface ApprovalManifest {
  publicationMode?: "snapshot" | "eligible";
  version: number;
  listings: Record<string, Approval>;
  business?: Record<string, string>;
  sellers?: Record<string, {source: string; fields: Record<string, string>}>;
  groups?: Record<string, string>;
}

async function reviewIndex(bucket: R2Bucket): Promise<ReviewPointer> {
  const object = await bucket.get(reviewPointer);
  if (!object) return { version: 1, groups: {} };
  const release = await object.json<{ version: number; approvalReview?: ReviewPointer["groups"] }>();
  const groups = release.approvalReview ?? {};
  if (release.version !== 1 || typeof groups !== "object" || Array.isArray(groups)) throw new Error("Invalid approval review");
  return { version: 1, groups };
}

async function reviewObject<T>(bucket: R2Bucket, hash: string): Promise<T> {
  if (!hashPattern.test(hash)) throw new Error("Invalid approval snapshot");
  const object = await bucket.get(`${reviewPrefix}/objects/${hash}`);
  if (!object) throw new Error("Approval snapshot unavailable");
  return object.json<T>();
}

async function readApprovals(bucket: R2Bucket) {
  const object = await bucket.get(approvalsKey);
  const data: ApprovalManifest = object ? await object.json<ApprovalManifest>() : { version: 1, listings: {}, groups: {} };
  if (data.version !== 1 || !data.listings || Array.isArray(data.listings)) throw new Error("Invalid approvals");
  return { data, etag: object?.httpEtag };
}

export async function publicationStatus(bucket: R2Bucket): Promise<Response> {
  const [manifest, pointer] = await Promise.all([bucket.head(approvalsKey), bucket.get(publicPointer)]);
  const release = await pointer?.json<{ approvalRevision?: string; listingCount?: number }>();
  const current = {
    published: release?.listingCount ?? null,
    requestedAt: manifest?.uploaded.getTime() ?? null,
    publishedAt: pointer?.uploaded.getTime() ?? null,
  };
  if (!manifest) return json({ ...current, stage: "idle" });
  if (release?.approvalRevision === manifest.etag) return json({ ...current, stage: "complete" });

  const progress = await bucket.get(`geo-public/progress/${manifest.etag}.json`);
  if (!progress) return json({ ...current, stage: "queued" });
  const { stage, attempt, done, total, count, at } = await progress.json<{
    stage: string; attempt: number; done?: number; total?: number; count?: number; at: number;
  }>();
  return json({ ...current, stage, attempt, done, total, count, at });
}

export async function reviewCandidates(request: Request, bucket: R2Bucket): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const source = params.get("source");
  const page = Number(params.get("page") ?? "0");
  if ((source !== null && !sourcePattern.test(source)) || !Number.isSafeInteger(page) || page < 0) {
    return error(400, "invalid_review_filter");
  }
  const [index, { data, etag }] = await Promise.all([reviewIndex(bucket), readApprovals(bucket)]);
  const automatic = data.publicationMode === "eligible";
  const metadata = {
    automatic,
    business: { ...defaultBusiness, ...data.business },
    customBusiness: !!data.business,
    editVersion: etag ?? null,
  };
  const groups = Object.entries(index.groups).map(([key, group]) => ({
    source: key, count: group.count,
    approval: automatic ? "automatic" : data.groups?.[key] === group.revision ? "current" : data.groups?.[key] ? "previous" : null,
  }));
  const selected = source ?? groups[0]?.source;
  const summary = selected ? index.groups[selected] : undefined;
  if (!selected || !summary) return json({ ...metadata, groups, source: null, page: 0, pages: 0, candidates: [] });
  const group = await reviewObject<ReviewGroup>(bucket, summary.revision);
  if (group.source !== selected || page >= group.pages.length) return error(400, "invalid_review_filter");
  const [rows, { bands }] = await Promise.all([reviewObject<Candidate[]>(bucket, group.pages[page]), loadMargins(bucket)]);
  const candidates = rows.map(({ id, name, priceManwon, photos }) => {
    const direct = data.listings[id];
    const groupApproval = data.groups?.[selected];
    const status = automatic ? direct?.photos.length !== 0 : direct
      ? (!direct.source || direct.source === selected) && photos.some(photo => direct.photos.includes(photo))
      : groupApproval === summary.revision ? true : groupApproval ? null : false;
    const seller = data.sellers?.[id];
    const options = seller?.source === selected ? seller.fields.options : null;
    return { id, name, priceManwon, saleManwon: sellingPrice(priceManwon, name, bands),
      photoCount: photos.length, approved: status, seller: options ? {options} : null };
  });
  return json({ ...metadata, groups, source: selected, revision: summary.revision, page, pages: group.pages.length, candidates });
}

const businessKeys = [...Object.keys(defaultBusiness), "email"];
const optionKeys = ["options"];

function validatedFields(value: unknown, business: boolean): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const fields: Record<string, string> = {};
  const keys = business ? businessKeys : optionKeys;
  if (Object.keys(value).some(key => !keys.includes(key))) return null;
  for (const key of keys) {
    const raw = Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : "";
    if (typeof raw !== "string" || raw.length > (key === "options" ? 500 : 120) || /[\u0000-\u001f<>]/u.test(raw)) return null;
    // An explicitly cleared fax must override the default number.
    if (raw.trim() || key === "fax") fields[key] = raw.trim();
    else if (key !== "email") return null;
  }
  if (business) {
    if (!/^\d{3}-\d{2}-\d{5}$/.test(fields.number) || (fields.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email))) return null;
  }
  return fields;
}

export async function saveApprovals(request: Request, bucket: R2Bucket, actor: string): Promise<Response> {
  const { source, revision, action, scope, page, ids, confirmed, fields, editVersion } = await readJson(request, 8192);
  const editing = action === "disclose";
  const removeById = action === "revoke" && scope === "listingId";
  if (editing) {
    if (confirmed !== true || (scope !== "business" && scope !== "seller")) return error(400, "invalid_disclosure");
  } else if (!removeById && (
    (action !== "approve" && action !== "revoke") || (scope !== "source" && scope !== "listings")
    || (action === "approve" && confirmed !== true)
  )) return error(400, "approval_confirmation_required");

  const { data, etag } = await readApprovals(bucket);
  const automatic = data.publicationMode === "eligible";
  if ((editing || removeById) && (etag ?? null) !== editVersion) return error(409, "approvals_changed");
  if (removeById) {
    if (!automatic || !Array.isArray(ids) || ids.length !== 1 || typeof ids[0] !== "string" || !idPattern.test(ids[0])) {
      return error(400, "invalid_approval_selection");
    }
    const id = ids[0];
    const current = await fromPublic(bucket, "/cars/" + id + "/", true);
    if (!current?.ok) return error(404, "not_public");
    data.listings[id] = { photos: [] };
    return persist(bucket, data, etag, actor, 1, action);
  }
  if (automatic && scope === "source") return error(409, "automatic_publication");
  const details = editing && fields !== null ? validatedFields(fields, scope === "business") : null;
  if (editing && fields !== null && !details) return error(400, "invalid_disclosure");
  if (scope === "business") {
    data.business = details ?? undefined;
    return persist(bucket, data, etag, actor, 1, action);
  }
  if (typeof source !== "string" || !sourcePattern.test(source) || typeof revision !== "string" || !hashPattern.test(revision)) {
    return error(400, "invalid_review_filter");
  }
  const index = await reviewIndex(bucket);
  const summary = index.groups[source];
  if (summary?.revision !== revision) return error(409, "approval_candidates_changed");
  let count = summary.count;
  const groups = { ...data.groups };
  if (scope === "source") {
    if (action === "approve") groups[source] = revision;
    else delete groups[source];
  } else {
    if (
      typeof page !== "number" || !Number.isSafeInteger(page) || page < 0
      || !Array.isArray(ids) || ids.length === 0 || ids.length > 50
      || ids.some(id => typeof id !== "string" || !idPattern.test(id)) || new Set(ids).size !== ids.length
    ) return error(400, "invalid_approval_selection");
    const group = await reviewObject<ReviewGroup>(bucket, revision);
    if (group.source !== source || page >= group.pages.length) return error(409, "approval_candidates_changed");
    const rows = await reviewObject<Candidate[]>(bucket, group.pages[page]);
    const selected = rows.filter(row => ids.includes(row.id));
    if (selected.length !== ids.length) return error(409, "approval_candidates_changed");
    if (editing) {
      if (selected.length !== 1) return error(400, "invalid_disclosure");
      const id = selected[0].id;
      data.sellers ??= {};
      if (details) data.sellers[id] = { source, fields: details };
      else delete data.sellers[id];
      // Disclosure edits must never approve a listing or widen its photo grant.
      return persist(bucket, data, etag, actor, 1, action);
    }
    for (const row of selected) {
      if (action === "revoke") data.listings[row.id] = { source, photos: [] };
      else if (automatic) delete data.listings[row.id];
      else {
        const existing = data.listings[row.id];
        const inspection = existing && (!existing.source || existing.source === source) ? existing.inspection : undefined;
        data.listings[row.id] = { source, photos: row.photos, inspection };
      }
    }
    count = selected.length;
  }
  data.groups = groups;
  return persist(bucket, data, etag, actor, count, action);
}

async function persist(bucket: R2Bucket, data: ApprovalManifest, etag: string | undefined, actor: string, count: number, action: unknown) {
  const saved = await bucket.put(approvalsKey, JSON.stringify({
    ...data, updatedAt: Date.now(), updatedBy: actor,
  }), {
    onlyIf: new Headers(etag ? { "If-Match": etag } : { "If-None-Match": "*" }),
    httpMetadata: { contentType: "application/json", cacheControl: "no-store" },
  });
  if (!saved) return error(409, "approvals_changed");
  return json({ count, action });
}
