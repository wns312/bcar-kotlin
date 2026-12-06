"""Describe the shape of stored inspection references; keep full URLs private."""
from collections import Counter
import json
from pathlib import Path, PurePosixPath
import re
import sys
from urllib.parse import urlsplit

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError


def classify(reference):
    try:
        parsed = urlsplit(reference)
        host = parsed.hostname or ""
    except ValueError:
        return ("malformed", "", "", False)
    if parsed.username or parsed.password or not re.fullmatch(r"[a-z0-9.\-]*", host):
        return ("unsupported", "", "", False)
    if parsed.scheme and parsed.scheme not in {"https", "http"}:
        return ("non_web_scheme", "", "", False)
    suffix = PurePosixPath(parsed.path).suffix.lower()
    known_extensions = {".pdf", ".png", ".jpg", ".jpeg", ".webp", ".htm", ".html", ".php", ".asp", ".aspx", ".jsp"}
    return (parsed.scheme or ("protocol_relative" if host else "relative"), host, suffix if suffix in known_extensions else "", bool(parsed.query))


def main(out):
    table = boto3.resource("dynamodb", config=Config(connect_timeout=5, read_timeout=10)).Table("bcar-prod-cars")
    request = {
        "ProjectionExpression": "#detail.#reference",
        "FilterExpression": "#active = :yes AND attribute_exists(#detail.#reference)",
        "ExpressionAttributeNames": {"#detail": "detail", "#reference": "carCheckSrc", "#active": "isActive"},
        "ExpressionAttributeValues": {":yes": True},
        "ConsistentRead": True,
        "Limit": 40,
    }
    summary = Counter()
    blanks = 0
    for _ in range(6):
        response = table.scan(**request)
        for row in response["Items"]:
            value = row.get("detail", {}).get("carCheckSrc")
            if isinstance(value, str) and value.strip():
                summary[classify(value.strip())] += 1
            else:
                blanks += 1
            if summary.total() >= 30:
                break
        if summary.total() >= 30 or not response.get("LastEvaluatedKey"):
            break
        request["ExclusiveStartKey"] = response["LastEvaluatedKey"]
    value = {
        "nonblank": summary.total(), "blank": blanks,
        "categories": [
            {"scheme": scheme, "hostname": host, "pathExtension": extension, "hasQuery": has_query, "count": count}
            for (scheme, host, extension, has_query), count in summary.most_common()
        ],
    }
    Path(out).write_text(json.dumps(value))


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except ClientError as error:
        raise SystemExit(f"Read failed: {error.operation_name} ({error.response['Error']['Code']}).") from None
