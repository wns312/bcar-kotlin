"""Attach the latest stored inspection documents to a private GEO catalog."""

import argparse
import hashlib
import io
import json
import os
import re
import tempfile
import zipfile
from pathlib import Path
from urllib.parse import urlsplit

REPORT = "PERFORMANCE_REPORT"
SNAPSHOT = "PERFORMANCE_REPORT_SNAPSHOT"
EXTENSIONS = {
    "text/html": "html",
    "application/xhtml+xml": "html",
    "application/pdf": "pdf",
    "image/jpeg": "jpg",
    "image/png": "png",
    "application/zip": "zip",
}
HASH = re.compile(r"[a-f0-9]{64}")
LISTING = re.compile(r"thebestcar:([0-9]+)")
MAX_BYTES = 32 * 1024 * 1024


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def matching_references(table, source_id, car_number, source_url):
    request = {
        "KeyConditionExpression": "listingId = :listing",
        "FilterExpression": "carNumber = :car AND sourceUrl = :url AND #kind IN (:report, :snapshot)",
        "ExpressionAttributeNames": {"#kind": "type"},
        "ExpressionAttributeValues": {
            ":listing": source_id,
            ":car": car_number,
            ":url": source_url,
            ":report": REPORT,
            ":snapshot": SNAPSHOT,
        },
        "ProjectionExpression": "#kind, contentType, objectKey, sha256, sizeBytes, collectedAt",
        "ConsistentRead": True,
    }
    while True:
        page = table.query(**request)
        yield from page.get("Items", [])
        cursor = page.get("LastEvaluatedKey")
        if not cursor:
            return
        request["ExclusiveStartKey"] = cursor


def read_verified(row, read_object):
    digest = row["sha256"]
    key = row["objectKey"]
    size = int(row["sizeBytes"])
    if not HASH.fullmatch(digest) or key != f"inspection/sha256/{digest[:2]}/{digest}":
        raise ValueError("Invalid inspection archive reference")
    if not 0 < size <= MAX_BYTES:
        raise ValueError("Invalid inspection archive size")
    body = read_object(key)
    if len(body) != size or sha256(body) != digest:
        raise ValueError("Inspection archive checksum mismatch")
    return body


def snapshot_matches(data, original_hash):
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            original = archive.getinfo("original.html")
            view = archive.getinfo("view.html")
            if not (0 < original.file_size <= MAX_BYTES and 0 < view.file_size <= MAX_BYTES):
                return False
            return sha256(archive.read(original)) == original_hash
    except (KeyError, OSError, zipfile.BadZipFile, RuntimeError):
        return False


def save_asset(directory, row, data):
    extension = EXTENSIONS[row["contentType"]]
    name = f"{row['sha256']}.{extension}"
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as temp:
        temp.write(data)
    Path(temp.name).replace(directory / name)
    return {"file": name, "sha256": row["sha256"], "contentType": row["contentType"]}


def archive_files(source_id, choices, read_object, assets, *, snapshots_only=False):
    choices = sorted(choices, key=lambda row: row.get("collectedAt", ""), reverse=True)
    original = next(
        (row for row in choices if row["type"] == REPORT and row["contentType"] in EXTENSIONS
         and row["contentType"] != "application/zip"),
        None,
    )
    if original is None:
        return None
    html = original["contentType"] in ("text/html", "application/xhtml+xml")
    snapshots = [row for row in choices if row["type"] == SNAPSHOT and row["contentType"] == "application/zip"] if html else []
    if snapshots_only and not snapshots:
        return None
    body = read_verified(original, read_object)
    for snapshot in snapshots:
        data = read_verified(snapshot, read_object)
        if snapshot_matches(data, original["sha256"]):
            return {
                "sourceListingId": source_id, "original": save_asset(assets, original, body),
                "snapshot": save_asset(assets, snapshot, data),
            }
    if snapshots_only:
        return None
    return {"sourceListingId": source_id, "original": save_asset(assets, original, body)}


def attach_archives(catalog, cars, references, read_object, assets, *, snapshots_only=False):
    attached = 0
    for listing in catalog["listings"]:
        car_number = listing.pop("sourceVehicleNumber", None)
        source_id = listing.get("sourceListingId", "")
        match = LISTING.fullmatch(source_id) if isinstance(source_id, str) else None
        if not match or not car_number or not listing.get("active"):
            continue
        listing.pop("inspectionArchive", None)
        car = cars.get_item(Key={"carNumber": car_number}, ConsistentRead=True).get("Item", {})
        src = car.get("detail", {}).get("carCheckSrc")
        if car.get("isActive") is not True or car.get("detailPageNum") != match[1] or not src:
            continue
        choices = matching_references(references, source_id, car_number, src)
        files = archive_files(source_id, choices, read_object, assets, snapshots_only=snapshots_only)
        if files is not None:
            listing["inspectionArchive"] = files
            attached += 1
    return attached


def connect_tables(region, cars_table, reference_table):
    import boto3
    from botocore.config import Config

    dynamo = boto3.session.Session().resource(
        "dynamodb", region_name=region, config=Config(connect_timeout=5, read_timeout=15),
    )
    return dynamo.Table(cars_table), dynamo.Table(reference_table)


def connect_storage(region, cars_table, reference_table, secret_id, *, for_writes=False):
    import boto3
    from botocore.config import Config

    aws_config = Config(connect_timeout=5, read_timeout=15)
    cars, references = connect_tables(region, cars_table, reference_table)
    secrets = boto3.client("secretsmanager", region_name=region, config=aws_config)
    secret = json.loads(secrets.get_secret_value(SecretId=secret_id)["SecretString"])
    key_prefix = "bcar.asset.r2."
    endpoint = secret[key_prefix + "endpoint"]
    url = urlsplit(endpoint)
    if url.scheme != "https" or not url.hostname or url.username or url.password or url.query or url.fragment:
        raise ValueError("Invalid R2 endpoint")
    bucket = secret[key_prefix + "bucket"]
    s3 = boto3.client(
        "s3",
        endpoint_url=endpoint,
        region_name="auto",
        aws_access_key_id=secret[key_prefix + "access-key-id"],
        aws_secret_access_key=secret[key_prefix + "secret-access-key"],
        config=Config(
            connect_timeout=5, read_timeout=15, max_pool_connections=64 if for_writes else 24, s3={"addressing_style": "path"},
            **({"request_checksum_calculation": "when_required"} if for_writes else {}),
        ),
    )

    return cars, references, s3, bucket


def object_reader(s3, bucket):
    def read_object(key):
        response = s3.get_object(Bucket=bucket, Key=key)
        stream = response["Body"]
        try:
            return stream.read(MAX_BYTES + 1)
        finally:
            stream.close()

    return read_object


def connect(region, cars_table, reference_table, secret_id):
    cars, references, s3, bucket = connect_storage(region, cars_table, reference_table, secret_id)
    return cars, references, object_reader(s3, bucket)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("assets", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--region", default="ap-northeast-2")
    parser.add_argument("--cars-table", default="bcar-prod-cars")
    parser.add_argument("--reference-table", default="bcar-prod-asset-references")
    parser.add_argument("--r2-secret", default="bcar-prod-asset-r2")
    args = parser.parse_args()
    if args.output.exists():
        parser.error("Choose a new private output catalog.")
    catalog = json.loads(args.input.read_text(encoding="utf-8"))
    args.assets.mkdir(parents=True, exist_ok=True)
    backend = connect(args.region, args.cars_table, args.reference_table, args.r2_secret)
    count = attach_archives(catalog, *backend, args.assets)
    fd = os.open(args.output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as output:
        json.dump(catalog, output, ensure_ascii=False)
    print(f"Attached archived inspection records to {count} listings.")


if __name__ == "__main__":
    main()
