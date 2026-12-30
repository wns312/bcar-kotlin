"""Build a private Suwon plate map and persist the matched brokerage sale cycles."""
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
    if not all(type(n) is int and 0 < n < 2 ** 53 for n in (generation, expires_ms)):
        raise ValueError("Invalid GEO release")
    return {"releaseId": hashlib.sha256(pointer_bytes).hexdigest(), "generation": generation,
            "expiresMs": expires_ms, "cars": _published_cars(pointer, published_ids, catalog)}


def _published_cars(pointer, published_ids, catalog):
    if (not isinstance(pointer, dict) or pointer.get("version") != 1 or not isinstance(pointer.get("routes"), dict)
            or not isinstance(published_ids, list) or not published_ids
            or pointer.get("listingCount", len(published_ids)) != len(published_ids)):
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
    return cars


# Only the hash of this file is in current.json. It is never a customer route.
MARKET_PREFIX = "geo-private/owner-market/"


def _encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode()


def _digest(data):
    return hashlib.sha256(data).hexdigest()


class OwnerRelease:
    """Filter before rendering. Pin the private ledger to the same atomic R2 pointer as the site."""

    def __init__(self, previous, read, now_ms, *, allow_transfers=False):
        self.parent = _digest(_encode(previous))
        self.retired = []
        self.requested = {}
        self.applied = []
        self.generation = 1
        self.read = read
        if "ownerInventory" not in previous:
            return
        key = previous["ownerInventory"]
        if not isinstance(key, str) or not re.fullmatch("[a-f0-9]{64}", key):
            raise ValueError("Invalid private inventory reference")
        payload = read(MARKET_PREFIX + key)
        if not payload or _digest(payload) != key:
            raise ValueError("Missing or corrupt transfer history")
        prior = json.loads(payload)
        self.generation = prior["generation"] + 1
        self.retired = prior["retired"].copy()
        # A private comparison or a paused launch must preserve completed
        # transfers without consuming even a valid, previously queued request.
        if not allow_transfers:
            return
        self.request_key = MARKET_PREFIX + "requests/" + self.parent
        self.request_bytes = read(self.request_key)
        if self.request_bytes is None:
            return
        request = json.loads(self.request_bytes)
        if request["releaseId"] != self.parent:
            raise ValueError("Stale transfer plan")
        cars = {car["publicId"]: car for car in prior["cars"]}
        for transfer in request["offers"]:
            broker_id = transfer["brokerId"]
            old = cars.get(broker_id)
            if (not old or not old.get("broker") or broker_id in self.requested
                    or not re.fullmatch("p[a-f0-9]{21}", transfer["listingId"])
                    or type(transfer["version"]) is not int or transfer["version"] <= 0):
                raise ValueError("Invalid broker transfer")
            if transfer["untilMs"] > now_ms:
                self.requested[broker_id] = (old, transfer)

    def filter(self, catalog):
        held = {(r["plate"], r["presentation"]) for r in self.retired}
        kept, removed = [], set()
        for row in catalog["listings"]:
            key = row["publicId"]
            if (row.get("seller") or {}).get("trade") != "매매알선":
                kept.append(row)
                continue
            plate = "".join(unicodedata.normalize("NFC", row["registrationNumber"]).split())
            if (plate, row["presentationNumber"].strip()) in held:
                removed.add(key)
                continue
            broker = _broker_evidence(row)
            old, transfer = self.requested.get(key, (None, None))
            if old and old["carNumber"] == plate and broker == old["broker"]:
                self.retired.append({"plate": plate, "presentation": broker["presentation"],
                                     "brokerId": key, "listingId": transfer["listingId"],
                                     "version": transfer["version"], "sourceRelease": self.parent})
                self.applied.append(transfer)
                removed.add(key)
                continue
            kept.append(row)
        catalog["listings"] = kept
        catalog["reusedInspectionViews"] = [k for k in catalog["reusedInspectionViews"] if k not in removed]

    def validate(self, now_ms):
        if self.applied and (self.read(self.request_key) != self.request_bytes or
                             any(t["untilMs"] <= now_ms for t in self.applied)):
            raise ValueError("Transfer plan changed or expired")

    def attach(self, pointer, ids, catalog, put):
        # The producer of the snapshot establishes a bijection against the final
        # renderer output. The private file is immutable and uploaded before CAS.
        rows = _published_cars(pointer, ids, catalog)
        transferred = {r["plate"] for r in self.retired if r["sourceRelease"] == self.parent}
        if any(car["carNumber"] in transferred for car in rows):
            raise ValueError("Ambiguous transfer in new release")
        payload = _encode({"generation": self.generation, "cars": rows, "retired": self.retired})
        key = _digest(payload)
        put(MARKET_PREFIX + key, payload)
        pointer["ownerInventory"] = key
