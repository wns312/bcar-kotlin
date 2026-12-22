"""Build small listing photos from approved covers, never from a supplied URL."""

import base64
from io import BytesIO
import re

from botocore.exceptions import BotoCoreError, ClientError
from PIL import Image

from geo_preview_release import digest, get_optional, immutable, retry_connection
from photo_thumbnail import encode_thumbnail

# Bump the directory in PublicPhoto.cardFile too when changing the card profile.
CARD_DIR = "photos/cards-v1/"
PRIVATE_CARDS = "assets/thumbnails/cards-v1"
MAX_CARD_BYTES = 1024 * 1024
COVER = re.compile(r"([a-f0-9]{64})\.(jpg|webp|png)")
INLINE = re.compile(r' src="\./(photos/(?:cards-v1/)?[a-f0-9]{64}\.(?:jpg|webp|png))"')
VISIBLE = re.compile(r'photos/(?:cards-v1/)?[a-f0-9]{64}\.(?:jpg|webp|png)')
TYPES = {"jpg": "image/jpeg", "webp": "image/webp", "png": "image/png"}


def approved_covers(listings, published_ids):
    ids = set(published_ids)
    covers = {}
    for listing in listings:
        if listing["publicId"] not in ids:
            continue
        first = listing["photos"][0]
        match = COVER.fullmatch(first["file"])
        if not match or not first["approvedForPublicDisplay"]:
            raise ValueError("Invalid cover in public inventory")
        covers[match[1]] = match[2]
    return covers


def resized_photo(read_object, fingerprint, extension, *, hero=False):
    data = retry_connection(lambda: read_object(f"assets/sha256/{fingerprint[:2]}/{fingerprint}"))
    if digest(data) != fingerprint:
        raise ValueError("Cover integrity check failed")
    try:
        return encode_thumbnail(data, hero=hero), "image/webp"
    except (Image.DecompressionBombError, OSError, ValueError):
        # A decoder failure must not block withdrawing other listings. Serve
        # only the already approved, hash-checked original with its real MIME.
        print("Using the original approved photo for an unsupported cover.", flush=True)
        return data, TYPES[extension]


def collected_card(client, bucket, fingerprint):
    # Look up the derivative only after the original has passed publication checks.
    key = f"{PRIVATE_CARDS}/{fingerprint[:2]}/{fingerprint}.webp"
    response = retry_connection(lambda: get_optional(client, bucket, key))
    if response is None:
        return None
    body = response["Body"]
    try:
        metadata = response.get("Metadata", {})
        if (response.get("ContentType") != "image/webp" or metadata.get("source-sha256") != fingerprint
                or not 0 < response.get("ContentLength", 0) <= MAX_CARD_BYTES):
            return None
        data = body.read(MAX_CARD_BYTES + 1)
    finally:
        body.close()
    if len(data) != response["ContentLength"] or digest(data) != metadata.get("sha256"):
        return None
    try:
        with Image.open(BytesIO(data), formats=["WEBP"]) as image:
            if max(image.size) > 480 or image.is_animated:
                return None
            image.load()
    except (Image.DecompressionBombError, OSError, ValueError):
        return None
    return data


def card_photo(client, bucket, fingerprint, extension, read_object):
    try:
        data = collected_card(client, bucket, fingerprint)
    except (ClientError, BotoCoreError):
        # An unavailable derivative must not delay removing an old listing.
        print("Could not read the private thumbnail. Regenerating from the approved original.", flush=True)
        data = None
    if data is not None:
        return data, "image/webp"
    return resized_photo(read_object, fingerprint, extension)


def prepare_home(site, covers, read_object, client, bucket):
    """Inline only immediately visible covers. Other rounds keep their deferred URLs."""
    path = site / "index.html"
    if not covers:
        return set()
    home = path.read_text(encoding="utf-8")

    def embed(match):
        name = match[1]
        fingerprint = name.rsplit("/", 1)[1].split(".")[0]
        if fingerprint not in covers:
            raise ValueError("Home image was not approved")
        if name.startswith(CARD_DIR):
            data, mime = card_photo(client, bucket, fingerprint, covers[fingerprint], read_object)
        else:
            data, mime = resized_photo(read_object, fingerprint, covers[fingerprint], hero=True)
        return f' src="data:{mime};base64,{base64.b64encode(data).decode("ascii")}"'

    home = INLINE.sub(embed, home)
    path.write_text(home, encoding="utf-8")
    inventory = (site / "cars/index.html").read_text(encoding="utf-8")
    return set(VISIBLE.findall(home)) | set(VISIBLE.findall(inventory))


def card_routes(client, bucket, prefix, previous, covers, read_object, pool):
    def store(fingerprint):
        path = f"{CARD_DIR}{fingerprint}.webp"
        if path in previous.routes:
            return path, previous.routes[path]
        data, mime = card_photo(client, bucket, fingerprint, covers[fingerprint], read_object)
        return path, immutable(client, bucket, data, mime, prefix=prefix)

    # map schedules the conversions immediately, alongside the HTML uploads.
    return pool.map(store, sorted(covers))
