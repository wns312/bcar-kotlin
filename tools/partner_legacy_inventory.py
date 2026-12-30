"""Prepare a private, in-memory Suwon plate map from a finished GEO build. No I/O."""
import hashlib
import json
import re
import unicodedata


def _broker_evidence(row):
    # Use the final advertiser disclosure, never the raw mirror trade flag.
    seller = row.get("seller")
    if not isinstance(seller, dict) or seller.get("trade") != "매매알선":
        return None
    owner, presentation = seller.get("ownerDealer"), row.get("presentationNumber")
    if not isinstance(owner, str) or not isinstance(presentation, str):
        return None
    owner = unicodedata.normalize("NFC", owner.strip())
    presentation = presentation.strip()
    if (not 0 < len(owner) <= 100 or not any(c.isalpha() for c in owner)
            or not re.fullmatch(r"(?=.*[0-9])[가-힣A-Za-z0-9-]{1,48}", presentation)):
        return None
    return {"owner": owner, "presentation": presentation}


def prepare_snapshot(pointer_bytes, published_ids, catalog, *, generation, expires_ms):
    """Use the exact current.json bytes, final _geo-listings.json IDs and same-build catalog."""
    pointer = json.loads(pointer_bytes)
    if (not isinstance(pointer, dict) or pointer.get("version") != 1 or not isinstance(pointer.get("routes"), dict)
            or not isinstance(published_ids, list) or not published_ids
            or pointer.get("listingCount", len(published_ids)) != len(published_ids)
            or not all(type(n) is int and 0 < n < 2 ** 53 for n in (generation, expires_ms))):
        raise ValueError("Invalid GEO release")
    if not all(isinstance(key, str) and re.fullmatch(r"v[0-9a-f]{21}", key) for key in published_ids):
        raise ValueError("Invalid public ID")
    remaining = set(published_ids)
    if len(remaining) != len(published_ids):
        raise ValueError("Duplicate public ID")
    published = remaining.copy()
    cars, plates = [], set()
    for row in catalog["listings"]:
        key = row["publicId"]
        if key not in published:
            continue  # Renderer may have removed a candidate.
        if key not in remaining:
            raise ValueError("Ambiguous public ID")
        remaining.remove(key)
        raw = row.get("registrationNumber")
        plate = "".join(unicodedata.normalize("NFC", raw).split()) if isinstance(raw, str) else ""
        if not re.fullmatch(r"(?:[가-힣]{2})?[0-9]{2,3}[가-힣][0-9]{4}", plate) or plate in plates:
            raise ValueError("Invalid or duplicate plate")
        plates.add(plate)
        car = {"publicId": key, "carNumber": plate}
        broker = _broker_evidence(row)
        if broker:
            car["broker"] = broker
        cars.append(car)
    if remaining:
        raise ValueError("Missing published vehicle")
    return {"releaseId": hashlib.sha256(pointer_bytes).hexdigest(), "generation": generation,
            "expiresMs": expires_ms, "cars": cars}
