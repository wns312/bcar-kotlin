"""Publish a complete, private GEO release through a single R2 pointer."""

from concurrent.futures import ThreadPoolExecutor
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


def immutable(client, bucket, data, content_type):
    fingerprint = digest(content_type.encode() + b"\0" + data)
    key = f"{PREFIX}/objects/{fingerprint}"
    try:
        client.head_object(Bucket=bucket, Key=key)
    except ClientError as error:
        if error.response["Error"]["Code"] not in MISSING:
            raise
        try:
            client.put_object(Bucket=bucket, Key=key, Body=data, ContentType=content_type, IfNoneMatch="*")
        except ClientError as conflict:
            if conflict.response["Error"]["Code"] not in PRECONDITION_FAILED:
                raise
    return fingerprint


def publish(client, bucket, site, *, photo_exclusions=None):
    previous = get_optional(client, bucket, POINTER)
    current = json.loads(read_body(previous)) if previous else None
    buckets = {}
    files = sorted(path for path in site.rglob("*") if path.is_file() and path.name != "_routes.json")

    def store_file(path):
        name = path.relative_to(site).as_posix()
        data = path.read_bytes()
        content_type = mimetypes.guess_type(name)[0] or "application/octet-stream"
        if content_type.startswith("text/") or content_type in ("application/javascript", "application/json"):
            content_type += "; charset=utf-8"
        return name, immutable(client, bucket, data, content_type)

    def store_routes(entry):
        prefix, routes = entry
        return prefix, immutable(client, bucket, json_bytes(routes), "application/json")

    with ThreadPoolExecutor(max_workers=24) as pool:
        for name, key in pool.map(store_file, files):
            buckets.setdefault(digest(name.encode())[:2], {})[name] = key
        if photo_exclusions is not None:
            # This route is available to administrators through the private preview Worker.
            name = "_geo-photo-exclusions.json"
            key = immutable(client, bucket, json_bytes(photo_exclusions), "application/json")
            buckets.setdefault(digest(name.encode())[:2], {})[name] = key
        routes = dict(pool.map(store_routes, buckets.items()))

    pointer = {"version": 1, "routes": routes}
    if current == pointer:
        print("Private GEO release is current.")
        return False
    precondition = {"IfMatch": previous["ETag"]} if previous else {"IfNoneMatch": "*"}
    client.put_object(
        Bucket=bucket, Key=POINTER, Body=json_bytes(pointer), ContentType="application/json",
        CacheControl="no-store", **precondition,
    )
    print(f"Published {len(files) + (photo_exclusions is not None)} private GEO files.")
    return True
