"""Build small listing photos from approved covers, never from a supplied URL."""

import base64
from io import BytesIO
import re

from PIL import Image, ImageOps

from geo_preview_release import digest, immutable, retry_connection

# Bump the directory in PublicPhoto.cardFile too when changing the card profile.
CARD_DIR = "photos/cards-v1/"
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
    size, quality = (960, 80) if hero else (480, 73)
    try:
        with Image.open(BytesIO(data), formats=["JPEG", "WEBP", "PNG"]) as source:
            if source.width * source.height > 20_000_000:
                raise ValueError("Photo exceeds the resize limit")
            source.thumbnail((size, size), Image.Resampling.LANCZOS, reducing_gap=2.0)
            image = ImageOps.exif_transpose(source).convert("RGB")
            image.info.clear()
            output = BytesIO()
            image.save(output, "WEBP", quality=quality, method=3)
            return output.getvalue(), "image/webp"
    except (Image.DecompressionBombError, OSError, ValueError):
        # A decoder failure must not block withdrawing other listings. Serve
        # only the already approved, hash-checked original with its real MIME.
        print("Using the original approved photo for an unsupported cover.", flush=True)
        return data, TYPES[extension]


def prepare_home(site, covers, read_object):
    """Inline just the hero and the first row. Other images keep their lazy URLs."""
    path = site / "index.html"
    if not covers:
        return set()
    home = path.read_text(encoding="utf-8")

    def embed(match):
        name = match[1]
        fingerprint = name.rsplit("/", 1)[1].split(".")[0]
        if fingerprint not in covers:
            raise ValueError("Home image was not approved")
        data, mime = resized_photo(read_object, fingerprint, covers[fingerprint], hero=not name.startswith(CARD_DIR))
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
        data, mime = resized_photo(read_object, fingerprint, covers[fingerprint])
        return path, immutable(client, bucket, data, mime, prefix=prefix)

    # map schedules the conversions immediately, alongside the HTML uploads.
    return pool.map(store, sorted(covers))
