import io
import json
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from botocore.exceptions import ClientError
from PIL import Image

from geo_attach_inspection_archives import REPORT, SNAPSHOT
from geo_approval_candidates import approved_group_members, prepare_candidates
from geo_preview_release import POINTER, current_release, digest, publish, switch_release
from geo_publish_public import APPROVALS, PREFIX, approved_report, prepare_catalog, publish_inventory
from geo_refresh_preview import public_listing_id
from test_geo_refresh_preview import Bucket, car


class PublicLaunchTest(unittest.TestCase):
    def test_racing_releases_succeed_only_if_the_live_pointer_matches(self):
        storage = Bucket()
        previous = current_release(storage, "private", prefix=PREFIX)
        desired = {"version": 1, "routes": {}, "approvalRevision": "current"}
        self.assertTrue(switch_release(storage, "private", PREFIX, previous, desired, None))
        self.assertFalse(switch_release(storage, "private", PREFIX, previous, desired, None))
        with self.assertRaises(ClientError):
            switch_release(storage, "private", PREFIX, previous, dict(desired, approvalRevision="older"), None)

    def test_repeated_decision_marks_the_new_revision_without_rebuilding_identical_files(self):
        storage = Bucket()
        storage.objects[APPROVALS] = b'{"version":1,"listings":{},"updatedAt":1}'

        def render(command, **_):
            site = Path(command[-1].split('"')[-2])
            site.mkdir()
            (site / "_geo-listings.json").write_text("[]")

        def request():
            revision = digest(storage.objects[APPROVALS])
            with patch.dict(os.environ, GEO_APPROVAL_REVISION=revision):
                publish_inventory(None, storage, "private")
            pointer = json.loads(storage.objects[f"{PREFIX}/current.json"])
            self.assertEqual(revision, pointer["approvalRevision"])
            self.assertEqual(0, pointer["listingCount"])
            return pointer["routes"]

        with patch("geo_publish_public.subprocess.run", side_effect=render) as run:
            routes = request()
            storage.objects[APPROVALS] = b'{"version":1,"listings":{},"updatedAt":2}'
            self.assertEqual(routes, request())
            run.assert_called_once()

    def test_superseded_request_never_switches_the_release(self):
        storage = Bucket()
        storage.objects[APPROVALS] = b'{"version":1,"listings":{}}'
        with patch.dict(os.environ, GEO_APPROVAL_REVISION="old"):
            publish_inventory(None, storage, "private")
        self.assertNotIn(f"{PREFIX}/current.json", storage.objects)

        def change_while_rendering(command, **_):
            site = Path(command[-1].split('"')[-2])
            site.mkdir()
            (site / "_geo-listings.json").write_text("[]")
            storage.objects[APPROVALS] = b'{"version":1,"listings":{},"updatedAt":2}'

        with patch("geo_publish_public.subprocess.run", side_effect=change_while_rendering):
            with self.assertRaisesRegex(ValueError, "approvals changed"):
                publish_inventory(None, storage, "private")
        self.assertNotIn(f"{PREFIX}/current.json", storage.objects)

    def test_source_approval_uses_the_reviewed_snapshot_and_pins_the_photos(self):
        bucket = Bucket()
        salt = b"x" * 32
        vehicle = car("example", "333")
        key = ("thebestcar:333", vehicle["carNumber"])
        listing = {
            "publicId": public_listing_id(vehicle, salt),
            "manufacturer": "기아", "model": "모닝", "priceManwon": 700,
            "photos": [{"file": "1" * 64 + ".jpg"}], "approvalSource": "thebestcar",
        }
        groups = prepare_candidates(bucket, "private", [listing], {})
        self.assertEqual(1, groups["thebestcar"]["count"])
        reviewed = groups["thebestcar"]["revision"]
        read = bucket.objects.__getitem__
        grants = approved_group_members({"thebestcar": reviewed}, read)
        current = {"order": 0, "sourceUrl": "/photo.jpg", "contentType": "image/jpeg", "collectedAt": "2026-12-14T00:00:00Z"}

        def inventory(value):
            photo = dict(current, sha256=value, objectKey=f"assets/sha256/{value[:2]}/{value}")
            return ({key: vehicle}, {}, {key: [photo]}, {})

        with tempfile.TemporaryDirectory() as directory:
            assets = Path(directory)
            self.assertEqual(1, len(prepare_catalog(inventory("1" * 64), {}, read, assets, salt, grants)["listings"]))
            listing["photos"] = [{"file": "2" * 64 + ".jpg"}]
            prepare_candidates(bucket, "private", [listing], groups)
            self.assertEqual([], prepare_catalog(inventory("2" * 64), {}, read, assets, salt, grants)["listings"])
            self.assertEqual(grants, approved_group_members({"thebestcar": reviewed}, read))
            revoked = {listing["publicId"]: {"source": "thebestcar", "photos": []}}
            self.assertEqual([], prepare_catalog(inventory("1" * 64), revoked, read, assets, salt, grants)["listings"])
            vehicle["detail"]["sourceKey"] = "carmodoo:no1-kcar"
            self.assertEqual([], prepare_catalog(inventory("1" * 64), {}, read, assets, salt, grants)["listings"])

    def test_only_active_listings_with_approved_current_photos_are_projected(self):
        salt = b"x" * 32
        first = car("example-one", "111")
        second = car("example-two", "222")
        first["detail"]["images"].append("/new-photo.jpg")
        vehicles = {
            ("thebestcar:111", first["carNumber"]): first,
            ("thebestcar:222", second["carNumber"]): second,
        }
        approved, replacement = "1" * 64, "2" * 64
        photos = {key: [
            {"order": 0, "sourceUrl": "/photo.jpg", "sha256": approved, "objectKey": f"assets/sha256/11/{approved}",
             "contentType": "image/jpeg", "collectedAt": "2026-12-13T00:00:00Z"},
            {"order": 1, "sourceUrl": "/new-photo.jpg", "sha256": replacement, "objectKey": f"assets/sha256/22/{replacement}",
             "contentType": "image/jpeg", "collectedAt": "2026-12-14T00:00:00Z"},
        ] for key in vehicles}
        approvals = {public_listing_id(first, salt): {"photos": [approved]}}
        with tempfile.TemporaryDirectory() as assets:
            inventory = (vehicles, {}, photos, {})
            listing, = prepare_catalog(inventory, approvals, None, Path(assets), salt)["listings"]
            self.assertEqual([f"{approved}.jpg"], [photo["file"] for photo in listing["photos"]])
            self.assertNotIn("sourceVehicleNumber", listing)
            self.assertNotIn("inspectionArchive", listing)
            first["isActive"] = False
            self.assertEqual([], prepare_catalog(inventory, approvals, None, Path(assets), salt)["listings"])

    def test_public_report_serves_reviewed_images_for_the_matching_zip_only(self):
        def archive_row(kind, body, date, content_type):
            fingerprint = digest(body)
            return {"type": kind, "sha256": fingerprint, "collectedAt": date, "sizeBytes": len(body),
                    "contentType": content_type, "objectKey": f"inspection/sha256/{fingerprint[:2]}/{fingerprint}"}

        original_body = b"private original"
        original = archive_row(REPORT, original_body, "1", "text/html")
        bundle = io.BytesIO()
        with zipfile.ZipFile(bundle, "w") as archive:
            archive.writestr("original.html", original_body)
            archive.writestr("view.html", b"private view")
        snapshot_body = bundle.getvalue()
        snapshot = archive_row(SNAPSHOT, snapshot_body, "1", "application/zip")
        rendered = io.BytesIO()
        Image.new("RGB", (2, 2)).save(rendered, format="PNG")
        page = rendered.getvalue()
        name = digest(page) + ".png"
        storage = {original["objectKey"]: original_body, snapshot["objectKey"]: snapshot_body, f"geo-public/report-pages/{name}": page}
        approval = {"originalSha256": original["sha256"], "zipSha256": snapshot["sha256"], "pages": [name]}
        with tempfile.TemporaryDirectory() as directory:
            assets = Path(directory)
            read = storage.__getitem__
            report = approved_report([original, snapshot], approval, read, assets, "thebestcar:111")
            self.assertEqual([name], report["pages"])
            self.assertEqual([name], [path.name for path in assets.iterdir()])
            self.assertEqual(page, (assets / name).read_bytes())
            self.assertIsNone(approved_report([original], approval, read, assets, "thebestcar:111"))
            latest = archive_row(REPORT, b"new private original", "2", "text/html")
            self.assertIsNone(approved_report([original, snapshot, latest], approval, read, assets, "thebestcar:111"))

    def test_public_route_revocation_does_not_change_the_preview_release(self):
        bucket = Bucket()
        photo = f'photos/{"f" * 64}.jpg'
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text("public site")
            publish(bucket, "private", site)
            preview = bucket.objects[POINTER]
            publish(bucket, "private", site, prefix=PREFIX, photo_routes={photo: "f" * 64})
            self.assertEqual("f" * 64, current_release(bucket, "private", prefix=PREFIX).routes[photo])
            publish(bucket, "private", site, prefix=PREFIX)
            self.assertNotIn(photo, current_release(bucket, "private", prefix=PREFIX).routes)
            self.assertEqual(preview, bucket.objects[POINTER])
