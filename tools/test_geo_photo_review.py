import hashlib
import json
import unittest

from geo_photo_review import CACHE_PREFIX, cache_partition, classify, review_gallery
from test_geo_refresh_preview import Bucket


def ocr(*lines):
    rows = ["level\tpage_num\tblock_num\tpar_num\tline_num\tconf\ttext"]
    for index, line in enumerate(lines, 1):
        for token in line:
            word, confidence = (token, 90) if isinstance(token, str) else token
            rows.append(f"5\t1\t1\t1\t{index}\t{confidence}\t{word}")
    return "\n".join(rows)


def archived_photo(bucket, data):
    digest = hashlib.sha256(data).hexdigest()
    bucket.objects[f"assets/sha256/{digest[:2]}/{digest}"] = data
    return {"file": digest + ".jpg"}


def listing(listing_id, *photos):
    return {"publicId": listing_id, "manufacturer": "기아", "model": "모닝", "photos": list(photos)}


class PhotoReviewTest(unittest.TestCase):
    def test_requires_reliable_contact_and_ad_signals(self):
        self.assertEqual("ad-contact", classify(ocr(["차량", "상담"], ["０１０", "–", "１２３４", "–", "５６７８"])))
        self.assertEqual("ad-banner", classify(ocr(["구매", "상담"], ["전국", "탁송"])))
        self.assertEqual("review", classify(ocr(["상담"], [("010-1234-5678", 39)])))
        self.assertEqual("review", classify(ocr(["010-1234-5678"])))
        self.assertEqual("clear", classify(ocr(["123가4567", "AVANTE"])))
        self.assertEqual("clear", classify(ocr()))

    def test_reuses_one_decision_for_every_gallery_and_preserves_the_original(self):
        bucket = Bucket()
        ad = archived_photo(bucket, b"ad")
        first = archived_photo(bucket, b"first")
        last = archived_photo(bucket, b"last")
        expected_archive = dict(bucket.objects)
        calls = []

        def inspect(data):
            calls.append(data)
            return "ad-contact" if data == b"ad" else "clear"

        listings = [listing("test001", ad, first, last), listing("test002", ad), listing("test003", first)]
        stats, exclusions = review_gallery(listings, bucket, "private", limit=3, persist=True, inspect=inspect)
        self.assertCountEqual([b"ad", b"first", b"last"], calls)
        self.assertEqual([listing("test001", first, last), listing("test002"), listing("test003", first)], listings)
        self.assertEqual((2, 1, 3), (stats["hidden"], stats["without_photo"], stats["unique"]))
        self.assertEqual([
            {"listingId": "test002", "name": "기아 모닝", "excluded": 1, "total": 1, "reasons": {"ad-contact": 1}},
            {"listingId": "test001", "name": "기아 모닝", "excluded": 1, "total": 3, "reasons": {"ad-contact": 1}},
        ], exclusions)
        self.assertEqual(expected_archive, {k: bucket.objects[k] for k in expected_archive})
        self.assertTrue(all(k.startswith(CACHE_PREFIX) for k in set(bucket.objects) - set(expected_archive)))

        listings = [listing("test001", ad, last, first)]
        stats, exclusions = review_gallery(listings, bucket, "private", limit=3, persist=True, inspect=inspect)
        self.assertEqual(3, len(calls))
        self.assertEqual(0, stats["processed"])
        self.assertEqual([last, first], listings[0]["photos"])
        self.assertEqual("test001", exclusions[0]["listingId"])

    def test_dry_run_and_inconclusive_keep_unchecked_photos(self):
        bucket = Bucket()
        known = archived_photo(bucket, b"known")
        pending = archived_photo(bucket, b"pending")
        expected_archive = dict(bucket.objects)
        listings = [listing("test001", known, pending)]
        stats, exclusions = review_gallery(listings, bucket, "private", limit=1, persist=False, inspect=lambda _: "review")
        self.assertEqual((1, 1, 0), (stats["review"], stats["pending"], stats["hidden"]))
        self.assertEqual([], exclusions)
        self.assertEqual([known, pending], listings[0]["photos"])
        self.assertEqual(expected_archive, bucket.objects)

    def test_concurrent_cache_write_preserves_both_results(self):
        digest = hashlib.sha256(b"first").hexdigest()
        existing = digest[:2] + "0" * 62
        key = f"{CACHE_PREFIX}/{cache_partition(digest)}.json"

        class RacingBucket(Bucket):
            def put_object(self, Key, **options):
                if Key == key and Key not in self.objects:
                    self.objects[Key] = json.dumps({existing: "ad-banner"}).encode()
                return super().put_object(Key, **options)

        bucket = RacingBucket()
        first = archived_photo(bucket, b"first")
        listings = [listing("test001", first)]
        review_gallery(listings, bucket, "private", limit=1, persist=True, inspect=lambda _: "clear")
        self.assertEqual({existing: "ad-banner", digest: "clear"}, json.loads(bucket.objects[key]))


if __name__ == "__main__":
    unittest.main()
