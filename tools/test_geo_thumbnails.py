from concurrent.futures import ThreadPoolExecutor
import io
from pathlib import Path
import tempfile
import unittest

from PIL import Image

from geo_preview_release import current_release, digest, publish
from geo_publish_public import PREFIX
from geo_thumbnails import CARD_DIR, approved_covers, card_routes, prepare_home, resized_photo
from test_geo_refresh_preview import Bucket


class ThumbnailTest(unittest.TestCase):
    def setUp(self):
        self.bucket = Bucket()
        photo = io.BytesIO()
        Image.new("RGB", (1280, 960), "navy").save(photo, "JPEG", exif=b"Exif\0\0")
        self.raw = photo.getvalue()
        self.hash = digest(self.raw)
        self.path = CARD_DIR + self.hash + ".webp"
        self.bucket.objects[f"assets/sha256/{self.hash[:2]}/{self.hash}"] = self.raw
        self.read = self.bucket.objects.__getitem__
        self.listing = {
            "publicId": "sample1", "photos": [
                {"file": self.hash + ".jpg", "approvedForPublicDisplay": True},
                {"file": "a" * 64 + ".jpg", "approvedForPublicDisplay": True},
            ],
        }

    def test_only_published_covers_are_resized_and_hash_verified(self):
        covers = approved_covers([self.listing], ["sample1"])
        self.assertEqual({self.hash: "jpg"}, covers)
        self.assertEqual({}, approved_covers([self.listing], []))
        with self.assertRaises(ValueError):
            resized_photo(lambda _: b"changed", self.hash, "jpg")
        for hero, width in [(True, 960), (False, 480)]:
            data, mime = resized_photo(self.read, self.hash, "jpg", hero=hero)
            self.assertEqual("image/webp", mime)
            with Image.open(io.BytesIO(data)) as image:
                self.assertEqual((width, width * 3 // 4), image.size)
                self.assertNotIn("exif", image.info)

    def test_home_inlines_only_first_screen_and_removal_drops_old_routes(self):
        with tempfile.TemporaryDirectory() as folder, ThreadPoolExecutor(2) as pool:
            site = Path(folder)
            (site / "cars").mkdir()
            home = site / "index.html"
            home.write_text(f'<img src="./photos/{self.hash}.jpg"><img src="./{self.path}"><img data-src="./{self.path}">')
            (site / "cars/index.html").write_text(f'<img src="../{self.path}">')
            covers = {self.hash: "jpg"}
            with self.assertRaises(ValueError):
                prepare_home(site, {"a" * 64: "jpg"}, self.read)
            hot = prepare_home(site, covers, self.read)
            self.assertEqual(2, home.read_text().count("data:image/webp;base64,"))
            self.assertIn('data-src="./photos/cards-v1/', home.read_text())
            self.assertEqual({self.path}, hot)
            previous = current_release(self.bucket, "private", prefix=PREFIX)
            routes = card_routes(self.bucket, "private", PREFIX, previous, covers, self.read, pool)
            updates = []
            publish(self.bucket, "private", site, prefix=PREFIX, derived_routes=routes, derived_count=len(covers),
                    hot_paths=hot, progress=lambda done, total: updates.append((done, total)))
            self.assertEqual([(2, 3), (3, 3)], updates)
            previous = current_release(self.bucket, "private", prefix=PREFIX)
            key = previous.routes[self.path]
            self.assertEqual(key, previous.pointer["entrypoints"][self.path])
            reused = card_routes(self.bucket, "private", PREFIX, previous, covers, self.fail, pool)
            self.assertEqual({self.path: key}, dict(reused))
            home.write_text("No listings")
            (site / "cars/index.html").write_text("No listings")
            publish(self.bucket, "private", site, prefix=PREFIX)
            current = current_release(self.bucket, "private", prefix=PREFIX)
            self.assertNotIn(self.path, current.routes)
            self.assertNotIn(self.path, current.pointer["entrypoints"])
