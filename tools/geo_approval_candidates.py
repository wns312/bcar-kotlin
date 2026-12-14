"""Store immutable approval candidates from the published private inventory."""

from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import json
import re

from geo_preview_release import fingerprint, immutable, json_bytes

PREFIX = "geo-public/review"
SOURCE = re.compile(r"(?:thebestcar|carmodoo:[a-z0-9-]+)")
HASH = re.compile(r"[0-9a-f]{64}")
PAGE_SIZE = 50


def listing_source(vehicle):
    source = vehicle["detail"].get("sourceKey") or "thebestcar"
    return source if isinstance(source, str) and SOURCE.fullmatch(source) else None


def prepare_candidates(client, bucket, listings, previous):
    grouped = defaultdict(list)
    for listing in listings:
        source = listing.get("approvalSource")
        photos = [photo["file"].split(".", 1)[0] for photo in listing["photos"]]
        if not source or not photos:
            continue
        grouped[source].append({
            "id": listing["publicId"],
            "name": f"{listing['manufacturer']} {listing['model']}",
            "priceManwon": listing["priceManwon"],
            "photos": photos,
        })

    groups = {}
    for source, rows in sorted(grouped.items()):
        digest = fingerprint(json_bytes(rows), "application/json")
        prior = previous.get(source, {})
        if prior.get("digest") == digest:
            groups[source] = prior
            continue
        pages = [
            immutable(client, bucket, json_bytes(rows[offset:offset + PAGE_SIZE]), "application/json", prefix=PREFIX)
            for offset in range(0, len(rows), PAGE_SIZE)
        ]
        descriptor = {"source": source, "count": len(rows), "pages": pages}
        revision = immutable(client, bucket, json_bytes(descriptor), "application/json", prefix=PREFIX)
        groups[source] = {"revision": revision, "count": len(rows), "digest": digest}

    return groups


def review_object(read_object, hash_value):
    if not HASH.fullmatch(hash_value):
        raise ValueError("Invalid approval snapshot reference")
    body = read_object(f"{PREFIX}/objects/{hash_value}")
    if fingerprint(body, "application/json") != hash_value:
        raise ValueError("Approval snapshot checksum mismatch")
    return json.loads(body)


def approved_group_members(groups, read_object):
    result = {}
    for source, revision in groups.items():
        group = review_object(read_object, revision)
        if group["source"] != source:
            raise ValueError("Approval snapshot belongs to another source")
        with ThreadPoolExecutor(max_workers=12) as pool:
            pages = pool.map(lambda page: review_object(read_object, page), group["pages"])
            members = {row["id"]: {"photos": row["photos"]} for rows in pages for row in rows}
        if len(members) != group["count"]:
            raise ValueError("Approval snapshot has missing or duplicate listings")
        result[source] = members
    return result
