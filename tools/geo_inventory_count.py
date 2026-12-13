"""Inspect the remaining photo payloads at the approved source, without exposing identifiers."""

from collections import Counter
from io import BytesIO
import hashlib
import re
import json
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener
from urllib.parse import urljoin, urlsplit
from datetime import datetime, timezone

from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError
from PIL import Image

from geo_attach_inspection_archives import connect_storage
from geo_refresh_preview import attached_photos, read_pages

cars, refs, s3, bucket = connect_storage("ap-northeast-2", "bcar-prod-cars", "bcar-prod-asset-references", "bcar-prod-asset-r2")
gate = {"listingId": "asset-request-gate:thebestcar", "referenceId": "source"}
host = "image.carmodoo.com"
base = "https://thebestcar.kr/car/carView.html"
limit = 10 * 1024 * 1024

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

client = build_opener(NoRedirect())
counts = Counter()

def acquire():
    while True:
        now = int(time.time() * 1000)
        try:
            refs.update_item(Key=gate, UpdateExpression="SET nextRequestAt = :now + if_not_exists(requestIntervalMs, :default)",
                ConditionExpression="attribute_not_exists(pausedStatus) AND (attribute_not_exists(nextRequestAt) OR nextRequestAt <= :now) AND (attribute_not_exists(requestIntervalMs) OR requestIntervalMs BETWEEN :min AND :max)",
                ExpressionAttributeValues={":now": now, ":default": 1000, ":min": 250, ":max": 10000})
            return True
        except ClientError as e:
            if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
            state = refs.get_item(Key=gate, ConsistentRead=True).get("Item", {})
            if "pausedStatus" in state:
                counts[f"gate_paused_{state['pausedStatus']}"] += 1
                return False
            if not 250 <= state.get("requestIntervalMs", 1000) <= 10000:
                counts["gate_invalid"] += 1
                return False
            time.sleep(max(.05, (int(state.get("nextRequestAt", now)) - now) / 1000 + .05))

def probe(url):
    for _ in range(4):
        parts = urlsplit(url)
        if parts.hostname != host or parts.scheme not in ("http", "https") or parts.username or parts.password or parts.port not in (None, 80 if parts.scheme == "http" else 443):
            counts["excluded_host"] += 1
            return True
        canonical = f"https://{host}{parts.path or '/'}" + (f"?{parts.query}" if parts.query else "")
        if not acquire():
            return False
        try:
            with client.open(Request(canonical, headers={"User-Agent": "ReactorNetty/1.2.10"}), timeout=15) as response:
                body = response.read(limit + 1)
        except HTTPError as error:
            if error.code in (403, 429):
                refs.update_item(Key=gate,
                    UpdateExpression="SET pausedStatus = if_not_exists(pausedStatus, :status), pausedAt = if_not_exists(pausedAt, :now)",
                    ExpressionAttributeValues={":status": error.code, ":now": datetime.now(timezone.utc).isoformat()})
                counts[f"http_{error.code}"] += 1
                return False
            if error.code in (301, 302, 303, 307, 308) and error.headers.get("Location"):
                url = urljoin(canonical, error.headers["Location"])
                continue
            counts[f"http_{error.code}"] += 1
            return True
        except (URLError, TimeoutError, UnicodeError, ValueError):
            counts["request_error"] += 1
            return True

        if not body:
            counts["empty"] += 1
        elif len(body) > limit:
            counts["too_large"] += 1
        else:
            try:
                with Image.open(BytesIO(body)) as image:
                    kind = image.format.lower()
                    if kind not in ("jpeg", "png", "gif", "webp", "bmp", "tiff"):
                        kind = "other"
                    if image.width * image.height > 20_000_000:
                        counts[f"{kind}_too_many_pixels"] += 1
                    else:
                        try:
                            image.load()
                            counts[f"{kind}_valid"] += 1
                        except OSError:
                            counts[f"{kind}_invalid_pixels"] += 1
            except (OSError, Image.DecompressionBombError):
                prefix = body[:4096].lower()
                if body.startswith(b"\xff\xd8"):
                    key = "jpeg_invalid_header"
                elif b"<html" in prefix or b"<!doctype" in prefix:
                    key = "html"
                elif all(32 <= byte < 127 or byte in (10, 13, 9) for byte in body[:512]):
                    key = "text"
                    phrases = ("not found", "no image", "no photo", "missing", "does not exist", "doesn't exist", "404", "path", "invalid", "error", "access denied", "forbidden", "403", "429", "login", "no such key", "nosuchkey", "no file", "deleted", "data:image", "image/", "base64", "unauthorized", "not exist", "failed")
                    words = set(re.findall(rb"[a-z]{2,}", prefix))
                    safe = set(b"file image photo missing no exists exist not found bad invalid request error access denied forbidden failed data jpg jpeg png true false null unavailable resource been uploaded is cannot display sorry requested has deleted the or temporary unsupported html blocked denied exceeded ratelimit required".split())
                    safe.update(b"xml asp aspx string version encoding gif svg url method http https html title body script function status code response denied access login forbidden description contents length server windows message error exception application runtime directory upload occur occurred framework remote invalid references custom settings administrator authentication requested authorized authorization security required directory object aborted".split())
                    print("PHOTO_TEXT_SHAPE " + json.dumps({"length":len(body), "sha256":hashlib.sha256(body).hexdigest(),
                        "phrases":[phrase for phrase in phrases if phrase.encode() in prefix],
                        "known_tokens":[word.decode() for word in re.findall(rb"[a-z]{2,}", prefix[:160]) if word in safe],
                        "format": re.sub(rb"[a-z0-9]+", lambda match: match.group() if match.group() in safe else b"*", prefix[:90]).decode("ascii"),
                        "status": response.status,
                        "content_type_class": "image" if response.headers.get("Content-Type", "").startswith("image/") else "other",
                        "restricted": bool(words.intersection({b"captcha",b"login",b"blocked",b"unauthorized"})),
                        "starts_with_angle":prefix.startswith(b"<")}), flush=True)
                else:
                    key = "other"
                counts[key] += 1
        return True
    counts["too_many_redirects"] += 1
    return True

rows = list(read_pages(refs.query, KeyConditionExpression=Key("listingId").eq("asset-vehicle-queue:photos:prod-asset-repair-20261211"), ConsistentRead=True))
for row in rows:
    car = cars.get_item(Key={"carNumber": row.get("carNumber") or row["referenceId"]}, ConsistentRead=True).get("Item")
    if not car or not car.get("isActive") or not car.get("detail"):
        continue
    archived = set()
    for order, ref in attached_photos(car, refs):
        try:
            s3.head_object(Bucket=bucket, Key=ref["objectKey"])
            archived.add(order)
        except ClientError as error:
            if error.response["Error"]["Code"] not in ("404", "NotFound", "NoSuchKey"):
                raise
    if counts["text"] >= 8 or not all(counts["text"] >= 8 or probe(urljoin(base, url)) for index, url in enumerate(car["detail"].get("images", [])) if index not in archived):
        break
print("PHOTO_PAYLOAD_AUDIT " + json.dumps({"queue": len(rows), "counts": dict(counts)}, sort_keys=True), flush=True)
