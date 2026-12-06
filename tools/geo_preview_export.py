"""Read three active vehicles and the hashes of their matching archived photos."""
import hashlib
import json
import re
import sys
import uuid
from datetime import datetime, timezone

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

CARS = "bcar-prod-cars"
REFERENCES = "bcar-prod-asset-references"
TARGET = 3
PHOTO_LIMIT = 6
HASH = re.compile(r"[a-f0-9]{64}")
PRIVATE_TEXT = re.compile(r"[<>@]|\b\d{2,3}\s*[가-힣]\s*\d{4}\b|\d{2,3}[-. ]\d{3,4}[-. ]\d{4}|https?://")
FIELDS = (
    "carNumber", "title", "company", "detailPageNum", "price", "detail.category",
    "detail.modelYear", "detail.mileage", "detail.fuelType", "detail.color",
    "detail.gearBox", "detail.hasAccident", "detail.images", "detail.displacement",
)


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def label(value):
    value = " ".join(str(value or "").split())
    return value if len(value) <= 85 and not PRIVATE_TEXT.search(value) else ""


def read_current_photos(references, plate, source_id, urls):
    current = references.get_item(
        Key={"listingId": f"asset-current:thebestcar:{source_id}", "referenceId": digest(plate)},
        ConsistentRead=True,
    ).get("Item")
    if current is None:
        return None
    expected = digest("".join(f"{len(url.encode('utf-16-le')) // 2}:{url}" for url in urls))
    if current.get("carNumber") != plate or current.get("photoListHash") != expected:
        return tuple()
    versions = current.get("versionsByOrder", {})
    return tuple(versions.get(str(i), "") for i in range(min(PHOTO_LIMIT, len(urls))))


def read_unambiguous_history(references, plate, source_id, urls):
    from boto3.dynamodb.conditions import Key

    request = {
        "KeyConditionExpression": Key("listingId").eq(f"thebestcar:{source_id}"),
        "ConsistentRead": True,
        "ProjectionExpression": "carNumber, #type, #order, sourceUrl, sha256",
        "ExpressionAttributeNames": {"#type": "type", "#order": "order"},
        "Limit": 80,
    }
    hashes = [set() for _ in range(min(PHOTO_LIMIT, len(urls)))]
    for _ in range(3):
        response = references.query(**request)
        for item in response["Items"]:
            position = int(item.get("order", -1))
            if (
                0 <= position < len(hashes) and item.get("carNumber") == plate
                and item.get("type") == "VEHICLE_IMAGE" and item.get("sourceUrl") == urls[position]
            ):
                hashes[position].add(item.get("sha256", ""))
        if not response.get("LastEvaluatedKey"):
            return tuple(next(iter(options)) if len(options) == 1 else "" for options in hashes)
        request["ExclusiveStartKey"] = response["LastEvaluatedKey"]
    return tuple()


def project(row, verified_at):
    detail = row.get("detail", {})
    company, model = label(row.get("company")), label(row.get("title"))
    if model.startswith(company + " "):
        model = model[len(company) + 1:]
    registered = re.fullmatch(r"(20\d\d)-(0[1-9]|1[0-2])", str(detail.get("modelYear", "")).strip())
    fuel, body = label(detail.get("fuelType")), label(detail.get("category"))
    price, mileage = int(row.get("price", 0)), int(detail.get("mileage", -1))
    source_id = row.get("detailPageNum", "")
    if (
        not all((company, model, fuel, body, registered, row.get("carNumber"), source_id.isdecimal()))
        or not 100 <= price <= 25000 or mileage < 0 or any(token in model for token in ("리스", "렌트", "승계"))
    ):
        return None
    result = {
        "publicId": "v" + uuid.uuid4().hex[:14],
        "active": True,
        "approvedForPublicDisplay": True,  # Used only to render this internal inspection.
        "manufacturer": company,
        "model": model,
        "firstRegistration": registered.group(),
        "fuel": fuel,
        "body": body,
        "priceManwon": price,
        "mileageKm": mileage,
        "color": label(detail.get("color")),
        "transmission": label(detail.get("gearBox")),
        "verifiedAt": verified_at,
    }
    accident = detail.get("hasAccident")
    if accident in ("유사고", "무사고"):
        result["hasAccident"] = accident
    displacement = int(detail.get("displacement", 0))
    if displacement > 0:
        result["engine"] = f"{displacement:,}cc"
    return result


def main(destination):
    database = boto3.resource("dynamodb", config=Config(connect_timeout=5, read_timeout=10))
    cars, references = database.Table(CARS), database.Table(REFERENCES)
    field_names = dict(enumerate(dict.fromkeys(part for field in FIELDS for part in field.split("."))))
    aliases = {name: f"#f{index}" for index, name in field_names.items()}
    names = {**{alias: name for name, alias in aliases.items()}, "#active": "isActive"}
    request = {
        "ProjectionExpression": ", ".join(".".join(aliases[part] for part in field.split(".")) for field in FIELDS),
        "FilterExpression": f"#active = :yes AND attribute_exists({aliases['detail']}.{aliases['images']})",
        "ExpressionAttributeNames": names,
        "ExpressionAttributeValues": {":yes": True},
        "Limit": 40,
        "ConsistentRead": True,
    }
    selection = []
    accepted = set()
    verified_at = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    deferred = []
    for _ in range(12):
        response = cars.scan(**request)
        for row in response["Items"]:
            projected = project(row, verified_at)
            if projected is None:
                continue
            plate, source_id = row["carNumber"], row["detailPageNum"]
            if plate in accepted:
                continue
            urls = row["detail"]["images"]
            if not all(isinstance(url, str) for url in urls) or len(urls) < 3:
                continue
            hashes = read_current_photos(references, plate, source_id, urls)
            good = tuple(sha for sha in (hashes or ()) if HASH.fullmatch(sha))
            if len(good) >= 3 and hashes[0] == good[0]:
                selection.append({**projected, "photoHashes": good})
                accepted.add(plate)
            elif hashes is None and len(deferred) < 12:
                deferred.append((projected, plate, source_id, urls))
            if len(selection) == TARGET:
                break
        if len(selection) == TARGET or not response.get("LastEvaluatedKey"):
            break
        request["ExclusiveStartKey"] = response["LastEvaluatedKey"]

    if len(selection) < TARGET:
        for projected, plate, source_id, urls in deferred:
            if plate in accepted:
                continue
            hashes = read_unambiguous_history(references, plate, source_id, urls)
            good = tuple(sha for sha in hashes if HASH.fullmatch(sha))
            if len(good) >= 3 and HASH.fullmatch(hashes[0]):
                selection.append({**projected, "photoHashes": good})
                accepted.add(plate)
            if len(selection) == TARGET:
                break
    if len(selection) < TARGET:
        raise SystemExit(f"Only {len(selection)} active vehicles had enough matched archived photos within the bounded pilot.")
    with open(destination, "w", encoding="utf-8") as output:
        json.dump({"site": {"baseUrl": "https://bcar-preview.invalid/"}, "listings": selection}, output, ensure_ascii=False)
    print(f"Verified {len(selection)} active vehicles and {sum(len(row['photoHashes']) for row in selection)} archived photo references.")


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except ClientError as error:
        raise SystemExit(f"AWS read failed: {error.operation_name} ({error.response['Error']['Code']}).") from None
