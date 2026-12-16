"""WebP encoder shared by the photo collector and the inventory publisher."""

from io import BytesIO

from PIL import Image, ImageOps

MAX_BYTES = 10 * 1024 * 1024
MAX_PIXELS = 20_000_000


def encode_thumbnail(data, *, hero=False):
    if not 0 < len(data) <= MAX_BYTES:
        raise ValueError("Invalid photo size")
    size, quality = (960, 80) if hero else (480, 73)
    with Image.open(BytesIO(data), formats=["JPEG", "WEBP", "PNG"]) as source:
        if source.width * source.height > MAX_PIXELS:
            raise ValueError("Photo exceeds the resize limit")
        resampling = getattr(Image, "Resampling", Image)  # Ubuntu 22.04 ships Pillow 9.0.
        source.thumbnail((size, size), resampling.LANCZOS, reducing_gap=2.0)
        image = ImageOps.exif_transpose(source).convert("RGB")
        image.info.clear()
        output = BytesIO()
        image.save(output, "WEBP", quality=quality, method=3)
        return output.getvalue()


if __name__ == "__main__":
    import sys

    sys.stdout.buffer.write(encode_thumbnail(sys.stdin.buffer.read(MAX_BYTES + 1)))
