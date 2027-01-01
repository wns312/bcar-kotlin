"""Hold identical option sets shared by distinct models without changing the source rows."""
from collections import defaultdict
from functools import cache
import json
from pathlib import Path
import re
import unicodedata

from geo_disclosures import vehicle_options
from geo_preview_release import digest, fingerprint, immutable, json_bytes, read_body, retry_connection

JSON = "application/json"
MARKER = 'data-option-review="pending"'


@cache
def model_names():
    path = Path(__file__).resolve().parents[1] / "geo-publisher/src/main/resources/vehicle-models.json"
    return {k: sorted(v, key=len, reverse=True) for k, v in json.loads(path.read_bytes()).items()}


def normalized(value):
    return "".join(unicodedata.normalize("NFKC", value).casefold().split())


def model_key(vehicle):
    # Use the same longest match as the detail renderer. An unknown grade is not a second model.
    title = (vehicle.get("title") or "").strip()
    make = "제네시스" if title.startswith("제네시스 ") else (vehicle.get("company") or "").strip()
    title = title.removeprefix(make + " ")
    model = next((m for m in model_names().get(make, ()) if title == m or title.startswith(m + " ")), "")
    return normalized(make), normalized(model)


def review_options(vehicles, listings, identify, previous):
    # Review all active supply, even if a peer is not yet approved for display.
    # A current public seller override replaces, rather than supplements, the raw choice.
    projected = {row["publicId"]: row for row in listings}
    signatures = {}
    makes, models = defaultdict(set), defaultdict(set)
    for vehicle in vehicles.values():
        if vehicle.get("isActive") is not True:
            continue
        pid = identify(vehicle)
        row = projected.get(pid)
        values = row["options"] if row is not None else vehicle_options(vehicle.get("detail") or {})
        keys = sorted(set(map(normalized, values)) - {""})
        # A single shared feature (or an explicit "none") is not an option combination.
        if len(keys) < 2:
            continue
        sig = digest(json_bytes(keys))
        signatures[pid] = sig
        make, model = model_key(vehicle)
        if make:
            makes[sig].add(make)
            if model:
                models[sig].add((make, model))

    repeated = {s for s in makes if len(makes[s]) > 1 or len(models[s]) > 1}
    # Keep a hold if a peer sells. A new listing or a corrected option set is assessed afresh.
    pending = {pid: sig for pid, sig in signatures.items() if sig in repeated or previous.get(pid) == sig}
    for pid, row in projected.items():
        if pid in pending:
            row["optionReviewRequired"] = True
        else:
            row.pop("optionReviewRequired", None)
    print(f"Option review: {len(vehicles)} active rows, {len(signatures)} combinations checked, "
          f"{len(repeated)} repeated sets, {len(pending)} held, {len(pending.keys() & projected.keys())} in catalog.",
          flush=True)
    return pending


def read_pending(client, bucket, previous, prefix):
    key = (previous.pointer or {}).get("optionReviewIndex")
    if not key:
        return {}
    if not re.fullmatch(r"[0-9a-f]{64}", key):
        raise ValueError("Invalid option review index")
    body = retry_connection(lambda: read_body(client.get_object(Bucket=bucket, Key=f"{prefix}/objects/{key}")))
    if fingerprint(body, JSON) != key:
        raise ValueError("Option review index integrity check failed")
    return json.loads(body)


def save_pending(client, bucket, prefix, pending):
    # Content-addressed, outside all site routes. Publish the reference with the release pointer.
    return immutable(client, bucket, json_bytes(pending), JSON, prefix=prefix) if pending else None


def verify_public_options(output, listings, published, reused):
    pending = {r["publicId"] for r in listings if r.get("optionReviewRequired")} & published
    for pid in published - set(reused):
        html = (output / "cars" / pid / "index.html").read_text(encoding="utf-8")
        if (MARKER in html) != (pid in pending) or (pid in pending and 'class="vehicle-options"' in html):
            raise ValueError("Option review and rendered disclosure disagree")
    print(f"Public option review: {len(pending)} pending of {len(published)} published, "
          f"{len(published) - len(pending)} normal.", flush=True)
