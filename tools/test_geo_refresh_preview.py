import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest

from botocore.exceptions import ClientError, SSLError
from unittest.mock import patch

from geo_preview_release import POINTER, PREFIX, immutable, publish
from geo_refresh_preview import active_inventory, prepare_catalog, photo_list_hash, scan_live_inventory


def car(number, listing):
    return {
        "carNumber": number, "detailPageNum": listing, "isActive": True, "company": "기아",
        "title": "기아 모닝", "price": 700,
        "detail": {"modelYear": "2021-01", "mileage": 35500, "fuelType": "휘발유", "category": "경차",
                   "images": ["/photo.jpg"]},
    }


class Cars:
    def __init__(self):
        self.rows = {"test-a": car("test-a", "111"), "test-b": car("test-b", "222")}

    def scan(self, **_):
        # A car can become inactive after the scan's response was prepared.
        return {"Items": [dict(row, isActive=True) for row in self.rows.values()]}

    def get_item(self, Key, **_):
        return {"Item": self.rows[Key["carNumber"]]}


class Photos:
    def __init__(self):
        self.stale = False

    def get_item(self, Key, **_):
        if Key["listingId"].endswith("222") and self.stale:
            return {"Item": {"carNumber": "test-b", "photoListHash": photo_list_hash(["/old.jpg"]),
                             "versionsByOrder": {"0": "0" * 64}}}
        return {}

    def query(self, ExpressionAttributeValues, **_):
        value = hashlib.sha256(ExpressionAttributeValues[":listing"].encode()).hexdigest()
        return {"Items": [{
            "sha256": value, "objectKey": f"assets/sha256/{value[:2]}/{value}",
            "contentType": "image/jpeg", "order": 0, "sourceUrl": "/photo.jpg",
            "collectedAt": "2026-12-08T01:00:00Z",
        }]}


class Bucket:
    def __init__(self):
        self.objects = {}
        self.reject = None

    def get_object(self, Key, **_):
        if Key not in self.objects:
            raise ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
        return {"Body": io.BytesIO(self.objects[Key]), "ETag": '"' + hashlib.sha256(self.objects[Key]).hexdigest() + '"'}

    def head_object(self, Key, **_):
        if Key not in self.objects:
            raise ClientError({"Error": {"Code": "404"}}, "HeadObject")

    def put_object(self, Key, Body, IfMatch=None, IfNoneMatch=None, **_):
        if self.reject and Key != POINTER:
            raise RuntimeError("Upload failed")
        if IfNoneMatch and Key in self.objects:
            raise ClientError({"Error": {"Code": "PreconditionFailed"}}, "PutObject")
        if IfMatch:
            assert IfMatch == self.get_object(Key)["ETag"]
        self.objects[Key] = Body


class RefreshTest(unittest.TestCase):
    def test_live_scan_separates_pause_from_assets_and_excludes_drafts(self):
        current = car("private", "121")
        draft = car("broken-\ufffd", "123")
        del draft["detail"]
        class Table:
            def __init__(self, rows):
                self.rows = rows

            def scan(self, Segment, **_):
                return {"Items": self.rows if Segment == 0 else []}

        gate = {"listingId": "asset-request-gate:thebestcar", "referenceId": "source", "pausedStatus": 403}
        photo = {"listingId": "thebestcar:121", "carNumber": "private", "type": "VEHICLE_IMAGE"}
        tables = (Table([current, draft]), Table([gate, photo]))
        with patch("geo_refresh_preview.connect_tables", return_value=tables), patch("sys.stdout", new_callable=io.StringIO) as output:
            vehicles, _, photos, _ = scan_live_inventory("cars", "refs", "region")
        self.assertEqual({("thebestcar:121", "private"): current}, vehicles)
        self.assertEqual({("thebestcar:121", "private"): [photo]}, photos)
        self.assertIn("thebestcar pause status 403", output.getvalue())
        self.assertNotIn("private", output.getvalue())

    def test_damaged_keys_are_counted_before_the_detail_filter_without_logging_identifiers(self):
        current = car("private-plate", "102")
        damaged = car("private-\ufffd", "222")
        del damaged["detail"]
        rows = [current, damaged, car("_control", "51"), dict(current, isActive=False, carNumber="old"),
                car("invalid-id", "bad")]
        with patch("sys.stdout", new_callable=io.StringIO) as output:
            self.assertEqual({("thebestcar:102", "private-plate"): current}, active_inventory(iter(rows)))
        self.assertEqual("GEO active keys: 3 active, 1 with replacement characters, 1 missing details\n",
                         output.getvalue())

    def test_rechecks_active_vehicles_and_never_falls_back_from_a_stale_pointer(self):
        cars, photos = Cars(), Photos()
        with tempfile.TemporaryDirectory() as directory:
            prepare = lambda: prepare_catalog(cars, photos, None, Path(directory), b"x" * 32)[0]["listings"]
            before = prepare()
            self.assertEqual(2, len(before))
            self.assertTrue(all("sourceVehicleNumber" not in entry for entry in before))
            cars.rows["test-a"]["isActive"] = False
            self.assertEqual([before[1]], prepare())
            photos.stale = True
            self.assertEqual([], prepare())

    def test_large_upload_retries_a_part_and_reuses_an_existing_object(self):
        class MultipartBucket(Bucket):
            def __init__(self):
                super().__init__()
                self.parts = {}
                self.attempts = 0

            def head_object(self, Key, **options):
                super().head_object(Key, **options)
                return {"ContentLength": len(self.objects[Key])}

            def create_multipart_upload(self, **_):
                return {"UploadId": "upload"}

            def upload_part(self, PartNumber, Body, **_):
                self.attempts += 1
                if self.attempts == 1:
                    raise SSLError(endpoint_url="https://example.test", error="EOF")
                self.parts[PartNumber] = Body
                return {"ETag": str(PartNumber)}

            def complete_multipart_upload(self, Key, MultipartUpload, **_):
                self.objects[Key] = b"".join(self.parts[part["PartNumber"]] for part in MultipartUpload["Parts"])

        bucket = MultipartBucket()
        with patch("geo_preview_release.PART_SIZE", 4), patch("geo_preview_release.sleep"):
            result = immutable(bucket, "private", b"test multipart bytes", "text/html")
            self.assertEqual(b"test multipart bytes", bucket.objects[f"{PREFIX}/objects/{result}"])
            attempts = bucket.attempts
            self.assertEqual(6, attempts)
            self.assertEqual(result, immutable(bucket, "private", b"test multipart bytes", "text/html"))
            self.assertEqual(attempts, bucket.attempts)

    def test_publish_replaces_routes_and_leaves_the_last_pointer_on_failed_upload(self):
        bucket = Bucket()
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            removed = site / "cars" / "v12345" / "index.html"
            removed.parent.mkdir(parents=True)
            removed.write_text("previous vehicle")
            (site / "index.html").write_text("old homepage")
            report = {"pending": 5, "listings": [{"listingId": "v12345", "excluded": 2, "total": 2}]}
            report_path = "_geo-photo-exclusions.json"
            self.assertTrue(publish(bucket, "private", site, photo_exclusions=report))
            old = bucket.objects[POINTER]
            partition = hashlib.sha256(report_path.encode()).hexdigest()[:2]
            old_route = json.loads(bucket.objects[f"geo-preview/inventory/objects/{json.loads(old)['routes'][partition]}"])
            self.assertEqual(report, json.loads(bucket.objects[f"geo-preview/inventory/objects/{old_route[report_path]}"]))
            self.assertFalse((site / report_path).exists())
            self.assertFalse(publish(bucket, "private", site, photo_exclusions=report))
            removed.unlink()
            (site / "index.html").write_text("new homepage")
            bucket.reject = True
            with self.assertRaisesRegex(RuntimeError, "Upload failed"):
                publish(bucket, "private", site)
            self.assertEqual(old, bucket.objects[POINTER])
            bucket.reject = False
            self.assertTrue(publish(bucket, "private", site))
            pointer = json.loads(bucket.objects[POINTER])
            routes = {
                entry for index in pointer["routes"].values()
                for entry in json.loads(bucket.objects[f"geo-preview/inventory/objects/{index}"])
            }
            self.assertEqual({"index.html"}, routes)
            self.assertEqual({"index.html"}, set(pointer["entrypoints"]))
            self.assertEqual(b"new homepage", bucket.objects[f"{PREFIX}/objects/{pointer['entrypoints']['index.html']}"])


if __name__ == "__main__":
    unittest.main()
