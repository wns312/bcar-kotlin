"""Publish a complete GEO release through a single R2 pointer."""

from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import hashlib
import json
import mimetypes
import os
import re
from threading import Lock
from time import sleep, time

from botocore.exceptions import ClientError, ConnectionClosedError, EndpointConnectionError, ReadTimeoutError, SSLError

PREFIX = "geo-preview/inventory"
POINTER = f"{PREFIX}/current.json"
ID_KEY = f"{PREFIX}/id-key"
PHOTO_EXCLUSIONS = "_geo-photo-exclusions.json"
MISSING = {"404", "NotFound", "NoSuchKey"}
PRECONDITION_FAILED = {"412", "PreconditionFailed"}
PART_SIZE = 8 * 1024 * 1024
TRANSIENT_CONNECTIONS = (ConnectionClosedError, EndpointConnectionError, ReadTimeoutError, SSLError)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def json_bytes(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode()


def get_optional(client, bucket, key):
    try:
        return client.get_object(Bucket=bucket, Key=key)
    except ClientError as error:
        if error.response["Error"]["Code"] not in MISSING:
            raise
        return None


def read_body(response):
    body = response["Body"]
    try:
        return body.read()
    finally:
        body.close()


def id_key(client, bucket, *, read_only=False):
    current = get_optional(client, bucket, ID_KEY)
    if current is None:
        if read_only:
            raise ValueError("Missing private preview ID key")
        value = os.urandom(32)
        try:
            client.put_object(Bucket=bucket, Key=ID_KEY, Body=value, IfNoneMatch="*")
            return value
        except ClientError as error:
            if error.response["Error"]["Code"] not in PRECONDITION_FAILED:
                raise
        current = client.get_object(Bucket=bucket, Key=ID_KEY)
    value = read_body(current)
    if len(value) != 32:
        raise ValueError("Invalid private preview ID key")
    return value


@dataclass(frozen=True)
class Release:
    pointer: dict | None
    etag: str | None
    routes: dict


def current_release(client, bucket, *, prefix=PREFIX):
    response = get_optional(client, bucket, f"{prefix}/current.json")
    if response is None:
        return Release(None, None, {})
    pointer = json.loads(read_body(response))
    if pointer.get("version") != 1 or not isinstance(pointer.get("routes"), dict):
        raise ValueError("Invalid GEO release")

    def read_index(digest):
        return json.loads(read_body(client.get_object(Bucket=bucket, Key=f"{prefix}/objects/{digest}")))

    with ThreadPoolExecutor(max_workers=24) as pool:
        routes = dict(item for index in pool.map(read_index, pointer["routes"].values()) for item in index.items())
    return Release(pointer, response["ETag"], routes)


def released_json(client, bucket, release, path, *, prefix=PREFIX):
    digest = release.routes.get(path)
    if digest is None:
        return {}
    return json.loads(read_body(client.get_object(Bucket=bucket, Key=f"{prefix}/objects/{digest}")))


def fingerprint(data, content_type):
    return digest(content_type.encode() + b"\0" + data)


def retry_connection(operation):
    for attempt in range(4):
        try:
            return operation()
        except TRANSIENT_CONNECTIONS as error:
            if attempt == 3 or (isinstance(error, SSLError) and "EOF" not in str(error)):
                raise
            sleep(2 ** attempt)


def object_exists(client, bucket, key, size):
    try:
        response = retry_connection(lambda: client.head_object(Bucket=bucket, Key=key))
    except ClientError as error:
        if error.response["Error"]["Code"] not in MISSING:
            raise
        return False
    if response["ContentLength"] != size:
        raise ValueError("Private GEO object size differs from its content address")
    return True


def put_large_object(client, bucket, key, data, content_type):
    upload = client.create_multipart_upload(Bucket=bucket, Key=key, ContentType=content_type)["UploadId"]
    parts = []
    completed = False
    try:
        for number, offset in enumerate(range(0, len(data), PART_SIZE), 1):
            part = data[offset:offset + PART_SIZE]
            result = retry_connection(lambda: client.upload_part(
                Bucket=bucket, Key=key, UploadId=upload, PartNumber=number, Body=part,
            ))
            parts.append({"PartNumber": number, "ETag": result["ETag"]})
        try:
            client.complete_multipart_upload(
                Bucket=bucket, Key=key, UploadId=upload, MultipartUpload={"Parts": parts},
            )
        except TRANSIENT_CONNECTIONS:
            # Completion may have succeeded even if the response was interrupted.
            if not object_exists(client, bucket, key, len(data)):
                raise
        completed = True
    finally:
        if not completed:
            client.abort_multipart_upload(Bucket=bucket, Key=key, UploadId=upload)


def immutable(client, bucket, data, content_type, *, prefix=PREFIX):
    value = fingerprint(data, content_type)
    key = f"{prefix}/objects/{value}"
    # A conditional PUT of an existing object is billable even on HTTP 412.
    # HEAD also finds files from older releases and partial uploads of a failed build.
    if object_exists(client, bucket, key, len(data)):
        return value
    if len(data) > PART_SIZE:
        put_large_object(client, bucket, key, data, content_type)
        return value
    try:
        retry_connection(lambda: client.put_object(
            Bucket=bucket, Key=key, Body=data, ContentType=content_type, IfNoneMatch="*",
        ))
    except ClientError as error:
        if error.response["Error"]["Code"] not in PRECONDITION_FAILED:
            raise
    return value


def update_preview_review(client, bucket, previous, approval_review, photo_exclusions):
    """Update only review metadata when the filtered preview and report inputs are identical."""
    pointer = dict(previous.pointer, approvalReview=approval_review)
    data = json_bytes(photo_exclusions)
    if previous.routes.get(PHOTO_EXCLUSIONS) != fingerprint(data, "application/json"):
        partition = digest(PHOTO_EXCLUSIONS.encode())[:2]
        routes = {
            name: value for name, value in previous.routes.items()
            if digest(name.encode())[:2] == partition
        }
        routes[PHOTO_EXCLUSIONS] = immutable(client, bucket, data, "application/json")
        pointer["routes"] = dict(previous.pointer["routes"])
        pointer["routes"][partition] = immutable(client, bucket, json_bytes(routes), "application/json")
    return switch_release(client, bucket, PREFIX, previous, pointer, None)


def listing_history(client, bucket, prefix, previous, buckets, pool):
    """Keep only pointers to superseded detail files, outside all customer routes."""
    prior = (previous.pointer or {}).get("history")
    now = int(time() * 1000)
    partitions = dict(prior["partitions"]) if prior else {}
    changes = {}
    for path, old in previous.routes.items():
        detail = re.fullmatch(r"cars/(v[a-f0-9]{21})/index\.html", path)
        if not detail:
            continue
        partition = digest(path.encode())[:2]
        if buckets.get(partition, {}).get(path) != old:
            changes.setdefault(partition, {})[detail[1]] = old

    def update(item):
        partition, replaced = item
        index = {}
        if partition in partitions:
            key = f"{prefix}/objects/{partitions[partition]}"
            index = json.loads(read_body(client.get_object(Bucket=bucket, Key=key)))
        for listing_id, old in replaced.items():
            index.setdefault(listing_id, []).append([now, old])
        return partition, immutable(client, bucket, json_bytes(index), "application/json", prefix=prefix)

    partitions.update(dict(pool.map(update, changes.items())))
    return {"since": prior["since"] if prior else now, "partitions": partitions}


def publish(
    client, bucket, site, *, photo_exclusions=None, previous=None, reused_paths=(),
    prefix=PREFIX, photo_routes=None, report_routes=None, before_switch=None, approval_review=None,
    approval_revision=None, listing_count=None, progress=None, derived_routes=(), derived_count=0, hot_paths=(),
    after_switch=None, detail_index=None, option_review_index=None,
):
    previous = previous if previous is not None else current_release(client, bucket, prefix=prefix)
    buckets = {}
    files = sorted(path for path in site.rglob("*") if path.is_file() and path.name != "_routes.json")

    total = len(files) + derived_count
    scheduled = set()
    scheduled_lock = Lock()

    def store_file(name, data, content_type):
        value = fingerprint(data, content_type)
        if previous.routes.get(name) == value:
            return value
        # Both releases serve a pinned ZIP viewer from the same immutable object store.
        shared_view = name.startswith("reports/") and name.endswith("/index.html")
        target = PREFIX if shared_view else prefix
        # All file futures must succeed before the pointer can move. Let just
        # one worker upload each distinct body, even for concurrent aliases.
        with scheduled_lock:
            if (target, value) in scheduled:
                return value
            scheduled.add((target, value))
        return immutable(client, bucket, data, content_type, prefix=target)

    def index_file(path):
        name = path.relative_to(site).as_posix()
        # Older Pages Functions serve unknown /cars/* files without applying margins.
        # Keep these source documents private even during a rolling deployment.
        if prefix == "geo-public/inventory" and name.startswith("cars/themes/"):
            name = "_geo-themes/" + name.removeprefix("cars/themes/")
        content_type = ("application/manifest+json" if name.endswith(".webmanifest")
                        else mimetypes.guess_type(name)[0] or "application/octet-stream")
        if content_type.startswith("text/") or content_type in ("application/javascript", "application/json"):
            content_type += "; charset=utf-8"
        data = path.read_bytes()
        return name, store_file(name, data, content_type)

    def store_routes(entry):
        partition, routes = entry
        data = json_bytes(routes)
        existing = (previous.pointer or {}).get("routes", {}).get(partition)
        value = fingerprint(data, "application/json")
        return partition, value if existing == value else immutable(client, bucket, data, "application/json", prefix=prefix)

    for name in reused_paths:
        buckets.setdefault(digest(name.encode())[:2], {})[name] = previous.routes[name]
    for references in (photo_routes, report_routes):
        for name, hash_value in (references or {}).items():
            buckets.setdefault(digest(name.encode())[:2], {})[name] = hash_value
    with ThreadPoolExecutor(max_workers=24) as pool:
        for done, (name, key) in enumerate(pool.map(index_file, files), start=1):
            buckets.setdefault(digest(name.encode())[:2], {})[name] = key
            if progress and (done % 500 == 0 or done == len(files)):
                progress(done, total)
        for done, (name, key) in enumerate(derived_routes, start=1):
            buckets.setdefault(digest(name.encode())[:2], {})[name] = key
            if progress and (done % 500 == 0 or done == derived_count):
                progress(len(files) + done, total)
            if done % 2000 == 0 or done == derived_count:
                print(f"Prepared {done} listing thumbnails.", flush=True)
        if photo_exclusions is not None:
            name = PHOTO_EXCLUSIONS
            key = store_file(name, json_bytes(photo_exclusions), "application/json")
            buckets.setdefault(digest(name.encode())[:2], {})[name] = key
        routes = dict(pool.map(store_routes, buckets.items()))
        if prefix == "geo-public/inventory":
            history = listing_history(client, bucket, prefix, previous, buckets, pool)

    # Resolve shared assets straight from the current release, without loading
    # a large photo partition for each request. Keep routes for older readers.
    common = ("index.html", "cars/index.html", "cars/catalog.json", "styles.css", "app.js",
              "assets/pretendard.woff2", "assets/chakey-ui.woff2", "assets/bcar-themes.webp",
              "assets/chakey-catch.svg", "assets/chakey-symbol.svg", "assets/chakey-search.svg", "assets/chakey-192.png",
              "admin/index.html", "admin.css", "admin.js", "_geo-listings.json")
    illustrations = (f"assets/drive/{file.name}" for file in sorted((site / "assets/drive").glob("*")))
    entrypoints = {}
    for name in (*common, *illustrations, *sorted(hot_paths)):
        partition = buckets.get(digest(name.encode())[:2], {})
        if name in partition:
            entrypoints[name] = partition[name]
    pointer = {"version": 1, "routes": routes, "entrypoints": entrypoints}
    if option_review_index is not None:
        pointer["optionReviewIndex"] = option_review_index
    if detail_index is not None:
        pointer["detailIndex"] = detail_index
    if prefix == "geo-public/inventory":
        pointer["history"] = history
    if approval_review is not None:
        pointer["approvalReview"] = approval_review
    if approval_revision is not None:
        pointer.update(approvalRevision=approval_revision, listingCount=listing_count)
    if not switch_release(client, bucket, prefix, previous, pointer, before_switch):
        return False
    if after_switch is not None:
        after_switch(previous.routes, buckets)
    print(f"Published {total + len(reused_paths) + (photo_exclusions is not None)} GEO files.")
    return True


def switch_release(client, bucket, prefix, previous, pointer, before_switch):
    if previous.pointer == pointer:
        print("GEO release is current.")
        return False
    if before_switch is not None:
        before_switch()
    precondition = {"IfMatch": previous.etag} if previous.etag else {"IfNoneMatch": "*"}
    key = f"{prefix}/current.json"
    try:
        client.put_object(
            Bucket=bucket, Key=key, Body=json_bytes(pointer), ContentType="application/json",
            CacheControl="no-store", **precondition,
        )
    except ClientError as error:
        # A concurrent collection build can publish the exact same release first.
        if error.response["Error"]["Code"] not in PRECONDITION_FAILED:
            raise
        if json.loads(read_body(client.get_object(Bucket=bucket, Key=key))) != pointer:
            raise
        return False
    return True
