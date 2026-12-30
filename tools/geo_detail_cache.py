"""Pin reusable details to a single release, never to a mutable listing ID alone."""

from dataclasses import dataclass
import json
from pathlib import Path
import re

from geo_preview_release import PREFIX, digest, fingerprint, immutable, json_bytes, read_body, retry_connection

HASH = re.compile(r"[0-9a-f]{64}")
DISCLOSURE = re.compile(rb'src="\.\./\.\./cars/disclosures/([0-9a-f]{64})\.html"')
HTML = "text/html; charset=utf-8"
JSON = "application/json"


def renderer_version():
    # R2 detail pages use stable, non-cacheable CSS and JS URLs. Template or
    # renderer changes still invalidate all entries, including report formatting.
    root = Path(__file__).resolve().parents[1] / "geo-publisher"
    files = [root / "build.gradle.kts", root.parent / "build.gradle.kts"]
    for directory in ("src/main/kotlin", "src/main/resources/templates"):
        files.extend(sorted(path for path in (root / directory).rglob("*") if path.is_file()))
    return digest(json_bytes([(str(path.relative_to(root.parent)), digest(path.read_bytes())) for path in files]))


def detail_path(public_id):
    return f"cars/{public_id}/index.html"


def disclosure_path(value):
    return f"cars/disclosures/{value}.html"


def read_index(client, bucket, previous, prefix):
    key = (previous.pointer or {}).get("detailIndex")
    if key is None:
        return {}
    if not HASH.fullmatch(key):
        raise ValueError("Invalid GEO detail index key")
    data = retry_connection(lambda: read_body(client.get_object(Bucket=bucket, Key=f"{prefix}/objects/{key}")))
    if fingerprint(data, JSON) != key:
        raise ValueError("GEO detail index integrity check failed")
    return json.loads(data)


@dataclass
class DetailCache:
    prefix: str
    inputs: dict
    hits: dict

    def finish(self, client, bucket, site, published):
        """Carry forward only details that survived the current render's eligibility checks."""
        index = {}
        reused = set()
        for public_id in published & self.inputs.keys():
            name = detail_path(public_id)
            page = site / name
            if public_id in self.hits:
                if page.exists():
                    raise ValueError("Unexpected output for a reused detail")
                record = self.hits[public_id]
                reused.add(name)
                reused.update(disclosure_path(key) for key in record["disclosures"])
            else:
                body = page.read_bytes()
                links = sorted(set(match.decode() for match in DISCLOSURE.findall(body))) if self.prefix != PREFIX else []
                for key in links:
                    if fingerprint((site / disclosure_path(key)).read_bytes(), HTML) != key:
                        raise ValueError("GEO disclosure integrity check failed")
                record = {"input": self.inputs[public_id], "detail": fingerprint(body, HTML), "disclosures": links}
            index[public_id] = record
        # Keep this index outside all addressable site routes. Switch it together with current.json.
        key = immutable(client, bucket, json_bytes(index), JSON, prefix=self.prefix) if index else None
        return reused, key


def prepare_details(client, bucket, catalog, previous, preview, *, prefix=PREFIX):
    # Only report_view-verified listings can be reused. Their current ZIP viewer
    # must also be the one pinned in this publisher's previous release.
    prior = read_index(client, bucket, previous, prefix)
    context = digest(json_bytes([renderer_version(), prefix, catalog["site"]]))
    numbers = catalog.get("listingNumbers", {})
    verified = set(catalog["reusedInspectionViews"])
    inputs, hits = {}, {}
    for listing in catalog["listings"]:
        pid = listing["publicId"]
        if pid not in verified:
            continue
        viewer = f"reports/{pid}/index.html"
        report = preview.routes[viewer]
        if not HASH.fullmatch(report) or not re.fullmatch(r"v[0-9a-f]{21}", pid):
            raise ValueError("Invalid GEO detail reference")
        # A public render consumes the exact sanitized preview page as well.
        source = preview.routes[detail_path(pid)] if prefix != PREFIX else None
        inputs[pid] = digest(json_bytes([context, listing, numbers.get(pid), report, source]))
        row = prior.get(pid)
        if (row and row["input"] == inputs[pid] and previous.routes.get(viewer) == report
                and HASH.fullmatch(row["detail"]) and previous.routes.get(detail_path(pid)) == row["detail"]
                and all(HASH.fullmatch(key) and previous.routes.get(disclosure_path(key)) == key
                        for key in row["disclosures"])):
            hits[pid] = row
    print(f"GEO detail reuse: {len(hits)} of {len(verified)} verified reports.", flush=True)
    return DetailCache(prefix, inputs, hits)
