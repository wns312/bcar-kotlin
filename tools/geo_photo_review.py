"""Classify vehicle photos locally and cache only the verdict in private R2."""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import csv
import hashlib
import io
import json
import os
import re
import subprocess
import unicodedata

from botocore.exceptions import ClientError
from PIL import Image, ImageOps, UnidentifiedImageError

from geo_preview_release import PRECONDITION_FAILED, get_optional, json_bytes, read_body

CACHE_PREFIX = "geo-preview/photo-review/v1"
HASH = re.compile(r"[a-f0-9]{64}")
CONTACT = re.compile(r"상담|문의|연락처|대표번호|전화번호|전화상담|매매상사|딜러")
DEALER = re.compile(r"자동차상사|자동차매매|카매매|[가-힣]{2,}모터스")
PROMOTIONS = (
    re.compile(r"판매문의|구매상담|상담문의|매물문의|상담환영"),
    re.compile(r"전액할부|무이자할부|할부상담|저금리할부"),
    re.compile(r"전국탁송|무료탁송|당일출고|전국배송"),
    re.compile(r"고가매입|차량매입|최고가매입|중고차매입"),
)
PHONE = re.compile(
    r"(?<![0-9])(?:(?:010|01[16789]|02|0[3-6][1-5]|070|080|050[2-8])"
    r"[ .()-]*[0-9]{3,4}[ .()-]*[0-9]{4}|1[568][0-9]{2}[ .-]*[0-9]{4})(?![0-9])"
)
CLEAR, REVIEW = "clear", "review"
BLOCKED = {"ad-contact", "ad-banner"}
VERDICTS = BLOCKED | {CLEAR, REVIEW}
MAX_PHOTO_BYTES = 10 * 1024 * 1024
MAX_PHOTO_PIXELS = 20_000_000


def classify(tsv):
    lines = {}
    tokens = csv.DictReader(io.StringIO(tsv), delimiter="\t", quoting=csv.QUOTE_NONE)
    fields = {"level", "page_num", "block_num", "par_num", "line_num", "conf", "text"}
    if tokens.fieldnames is None or not fields.issubset(tokens.fieldnames):
        raise ValueError("Tesseract did not return tabular OCR results")
    for token in tokens:
        if token["level"] != "5" or not token["text"]:
            continue
        key = tuple(token[field] for field in ("page_num", "block_num", "par_num", "line_num"))
        text = unicodedata.normalize("NFKC", token["text"]).translate(str.maketrans("–—−", "---"))
        lines.setdefault(key, []).append((text, float(token["conf"])))

    # Keep a separator where OCR was uncertain so it cannot join unrelated fragments.
    words = ["".join(text if confidence >= 60 else "|" for text, confidence in line) for line in lines.values()]
    numbers = [" ".join(text if confidence >= 70 else "|" for text, confidence in line) for line in lines.values()]
    phone = any(PHONE.search(line) for line in numbers)
    contact = any(CONTACT.search(line) or DEALER.search(line) for line in words)
    promotions = sum(any(pattern.search(line) for line in words) for pattern in PROMOTIONS)
    if phone and (contact or promotions):
        return "ad-contact"
    if promotions >= 2:
        return "ad-banner"
    if phone or contact or promotions:
        return REVIEW
    return CLEAR


def inspect_photo(data):
    try:
        with Image.open(io.BytesIO(data)) as source:
            if source.width * source.height > MAX_PHOTO_PIXELS:
                return None
            image = ImageOps.exif_transpose(source)
            image.thumbnail((1600, 1600))
            with io.BytesIO() as payload:
                image.convert("RGB").save(payload, format="PNG")
                rgb = payload.getvalue()
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError):
        return None

    try:
        result = subprocess.run(
            ["tesseract", "stdin", "stdout", "-l", "kor+eng", "--psm", "11", "-c", "tessedit_create_tsv=1"],
            input=rgb, capture_output=True, check=True, timeout=12,
            env={**os.environ, "OMP_THREAD_LIMIT": "1"},
        )
    except subprocess.TimeoutExpired:
        return None
    return classify(result.stdout.decode("utf-8-sig"))


def cache_partition(digest):
    return f"{int(digest[:2], 16) % 64:02x}"


def load_cache(client, bucket, partition):
    response = get_optional(client, bucket, f"{CACHE_PREFIX}/{partition}.json")
    if response is None:
        return None, {}
    entries = json.loads(read_body(response))
    if not isinstance(entries, dict) or any(
        not HASH.fullmatch(digest) or cache_partition(digest) != partition
        or not isinstance(verdict, str) or verdict not in VERDICTS
        for digest, verdict in entries.items()
    ):
        raise ValueError("Invalid GEO photo review cache")
    return response["ETag"], entries


def save_cache(client, bucket, partition, snapshot, updates):
    tag, entries = snapshot
    for _ in range(4):
        # A concurrent review may have already stored a verdict for the same digest.
        merged = updates | entries
        if merged == entries:
            return entries
        condition = {"IfMatch": tag} if tag else {"IfNoneMatch": "*"}
        try:
            client.put_object(
                Bucket=bucket, Key=f"{CACHE_PREFIX}/{partition}.json", Body=json_bytes(merged),
                ContentType="application/json", **condition,
            )
            return merged
        except ClientError as error:
            if error.response["Error"]["Code"] not in PRECONDITION_FAILED:
                raise
            tag, entries = load_cache(client, bucket, partition)
    raise RuntimeError("GEO photo review cache changed during every write attempt")


def review_gallery(listings, client, bucket, *, limit, persist, inspect=inspect_photo):
    galleries = [listing["photos"] for listing in listings if listing["photos"]]
    digests = dict.fromkeys(photo["file"].split(".", 1)[0] for photos in galleries for photo in photos)
    partitions = sorted({cache_partition(digest) for digest in digests})
    with ThreadPoolExecutor(max_workers=16) as pool:
        snapshots = dict(zip(partitions, pool.map(lambda p: load_cache(client, bucket, p), partitions)))
    statuses = {digest: verdict for _, entries in snapshots.values() for digest, verdict in entries.items()}

    # Check lead photos before the rest of the gallery when the first run has a backlog.
    covers = dict.fromkeys(photos[0]["file"].split(".", 1)[0] for photos in galleries)
    unchecked = [digest for digest in covers | digests if digest not in statuses]
    selected = unchecked[:limit]

    def check(digest):
        response = get_optional(client, bucket, f"assets/sha256/{digest[:2]}/{digest}")
        if response is None:
            return None
        body = response["Body"]
        try:
            data = body.read(MAX_PHOTO_BYTES + 1)
        finally:
            body.close()
        if len(data) > MAX_PHOTO_BYTES or hashlib.sha256(data).hexdigest() != digest:
            return None
        return inspect(data)

    updates = {}
    workers = min(4, os.cpu_count() or 1)
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for digest, verdict in zip(selected, pool.map(check, selected)):
            if verdict is not None:
                updates.setdefault(cache_partition(digest), {})[digest] = verdict

    def finish(partition):
        return save_cache(client, bucket, partition, snapshots[partition], updates[partition]) if persist else updates[partition]

    with ThreadPoolExecutor(max_workers=16) as pool:
        for entries in pool.map(finish, updates):
            statuses.update(entries)

    counts = Counter(statuses.get(digest, "pending") for digest in digests)
    hidden = 0
    photo_free = 0
    exclusions = []
    for listing in listings:
        before = listing["photos"]
        after = []
        reasons = Counter()
        for photo in before:
            verdict = statuses.get(photo["file"].split(".", 1)[0])
            if verdict in BLOCKED:
                reasons[verdict] += 1
            else:
                after.append(photo)
        listing["photos"] = after
        if reasons:
            excluded = len(before) - len(after)
            hidden += excluded
            photo_free += not after
            exclusions.append({
                "listingId": listing["publicId"], "name": f'{listing["manufacturer"]} {listing["model"]}',
                "excluded": excluded, "total": len(before), "reasons": dict(reasons),
            })
    exclusions.sort(key=lambda item: (item["excluded"] != item["total"], -item["excluded"], item["listingId"]))
    processed = sum(len(entries) for entries in updates.values())
    return {
        "unique": len(digests), "processed": processed, "errors": len(selected) - processed,
        "clear": counts[CLEAR], "review": counts[REVIEW], "blocked": sum(counts[k] for k in BLOCKED),
        "pending": counts["pending"], "hidden": hidden, "without_photo": photo_free,
    }, exclusions
