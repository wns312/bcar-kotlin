"""Publish a complete, private GEO release through a single R2 pointer."""

from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import hashlib
import json
import mimetypes
import os

from botocore.exceptions import ClientError

PREFIX = "geo-preview/inventory"
POINTER = f"{PREFIX}/current.json"
ID_KEY = f"{PREFIX}/id-key"
MISSING = {"404", "NotFound", "NoSuchKey"}
PRECONDITION_FAILED = {"412", "PreconditionFailed"}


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


def id_key(client, bucket):
    current = get_optional(client, bucket, ID_KEY)
    if current is None:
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


def current_release(client, bucket):
    response = get_optional(client, bucket, POINTER)
    if response is None:
        return Release(None, None, {})
    pointer = json.loads(read_body(response))
    if pointer.get("version") != 1 or not isinstance(pointer.get("routes"), dict):
        raise ValueError("Invalid private GEO release")

    def read_index(digest):
        return json.loads(read_body(client.get_object(Bucket=bucket, Key=f"{PREFIX}/objects/{digest}")))

    with ThreadPoolExecutor(max_workers=24) as pool:
        routes = dict(item for index in pool.map(read_index, pointer["routes"].values()) for item in index.items())
    return Release(pointer, response["ETag"], routes)


def released_json(client, bucket, release, path):
    digest = release.routes.get(path)
    if digest is None:
        return {}
    return json.loads(read_body(client.get_object(Bucket=bucket, Key=f"{PREFIX}/objects/{digest}")))


def fingerprint(data, content_type):
    return digest(content_type.encode() + b"\0" + data)


def immutable(client, bucket, data, content_type):
    value = fingerprint(data, content_type)
    try:
        client.put_object(
            Bucket=bucket, Key=f"{PREFIX}/objects/{value}", Body=data,
            ContentType=content_type, IfNoneMatch="*",
        )
    except ClientError as error:
        if error.response["Error"]["Code"] not in PRECONDITION_FAILED:
            raise
    return value


def publish(client, bucket, site, *, photo_exclusions=None, previous=None, reused_paths=()):
    previous = previous if previous is not None else current_release(client, bucket)
    buckets = {}
    files = sorted(path for path in site.rglob("*") if path.is_file() and path.name != "_routes.json")

    def store_file(name, data, content_type):
        value = fingerprint(data, content_type)
        if previous.routes.get(name) == value:
            return value
        return immutable(client, bucket, data, content_type)

    def index_file(path):
        name = path.relative_to(site).as_posix()
        content_type = mimetypes.guess_type(name)[0] or "application/octet-stream"
        if content_type.startswith("text/") or content_type in ("application/javascript", "application/json"):
            content_type += "; charset=utf-8"
        return name, store_file(name, path.read_bytes(), content_type)

    def store_routes(entry):
        prefix, routes = entry
        data = json_bytes(routes)
        existing = (previous.pointer or {}).get("routes", {}).get(prefix)
        value = fingerprint(data, "application/json")
        return prefix, value if existing == value else immutable(client, bucket, data, "application/json")

    for name in reused_paths:
        buckets.setdefault(digest(name.encode())[:2], {})[name] = previous.routes[name]
    with ThreadPoolExecutor(max_workers=24) as pool:
        for name, key in pool.map(index_file, files):
            buckets.setdefault(digest(name.encode())[:2], {})[name] = key
        if photo_exclusions is not None:
            name = "_geo-photo-exclusions.json"
            key = store_file(name, json_bytes(photo_exclusions), "application/json")
            buckets.setdefault(digest(name.encode())[:2], {})[name] = key
        routes = dict(pool.map(store_routes, buckets.items()))

    pointer = {"version": 1, "routes": routes}
    if previous.pointer == pointer:
        print("Private GEO release is current.")
        return False
    precondition = {"IfMatch": previous.etag} if previous.etag else {"IfNoneMatch": "*"}
    client.put_object(
        Bucket=bucket, Key=POINTER, Body=json_bytes(pointer), ContentType="application/json",
        CacheControl="no-store", **precondition,
    )
    print(f"Published {len(files) + len(reused_paths) + (photo_exclusions is not None)} private GEO files.")
    return True
