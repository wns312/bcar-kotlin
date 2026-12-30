import copy
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from geo_detail_cache import detail_path, disclosure_path, prepare_details
from geo_preview_release import PREFIX, Release, current_release, fingerprint, publish
from geo_publish_public import PREFIX as PUBLIC
from geo_refresh_preview import stage_reused_reports
from test_geo_refresh_preview import Bucket


class DetailCacheTest(unittest.TestCase):
    def setUp(self):
        self.bucket = Bucket()
        self.pid = "v" + "a" * 21
        self.path = detail_path(self.pid)
        self.viewer = f"reports/{self.pid}/index.html"
        self.preview = Release({}, None, {self.path: "1" * 64, self.viewer: "2" * 64})
        self.catalog = {
            "site": {"business": {"name": "Staging"}},
            "listings": [{"publicId": self.pid, "priceManwon": 800, "photos": ["front"]}],
            "reusedInspectionViews": [self.pid], "listingNumbers": {self.pid: "1234567"},
        }
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.site = Path(self.tmp.name)
        self.previous = Release(None, None, {})
        details = self.prepare()
        self.assertFalse(details.hits)
        (self.site / self.path).parent.mkdir(parents=True)
        (self.site / "cars/disclosures").mkdir()
        self.links = []
        for body in (b"trade", b"notifier"):
            path = disclosure_path(fingerprint(body, "text/html; charset=utf-8"))
            (self.site / path).write_bytes(body)
            self.links.append(path)
        (self.site / self.path).write_text("".join(f'<iframe src="../../{p}"></iframe>' for p in self.links))
        _, index = details.finish(self.bucket, "test", self.site, {self.pid})
        publish(self.bucket, "test", self.site, prefix=PUBLIC,
                report_routes={self.viewer: "2" * 64}, detail_index=index)
        self.previous = current_release(self.bucket, "test", prefix=PUBLIC)
        for name in [self.path, *self.links]:
            (self.site / name).unlink()

    def prepare(self, catalog=None):
        return prepare_details(self.bucket, "test", catalog or self.catalog, self.previous, self.preview, prefix=PUBLIC)

    def test_reuses_only_verified_details_and_reachable_disclosures(self):
        details = self.prepare()
        self.assertEqual({self.pid}, set(details.hits))
        catalog = dict(self.catalog, reusedDetails=list(details.hits))
        stage_reused_reports(catalog, self.preview, self.fail, self.site)
        paths, index = details.finish(self.bucket, "test", self.site, {self.pid})
        self.assertEqual({self.path, *self.links}, paths)
        self.assertEqual(self.previous.pointer["detailIndex"], index)
        self.assertEqual((set(), None), details.finish(self.bucket, "test", self.site, set()))
        self.assertFalse(self.prepare(dict(self.catalog, reusedInspectionViews=[])).hits)

    def test_listing_site_number_renderer_and_report_changes_invalidate_reuse(self):
        for key, value in (("priceManwon", 900), ("photos", []), ("hasMortgage", True)):
            changed = copy.deepcopy(self.catalog)
            changed["listings"][0][key] = value
            self.assertFalse(self.prepare(changed).hits)
        self.assertFalse(self.prepare(dict(self.catalog, site={})).hits)
        self.assertFalse(self.prepare(dict(self.catalog, listingNumbers={self.pid: "7654321"})).hits)
        with patch("geo_detail_cache.renderer_version", return_value="different"):
            self.assertFalse(self.prepare().hits)
        for path in [self.viewer, self.path]:
            with patch.dict(self.preview.routes, {path: "3" * 64}):
                self.assertFalse(self.prepare().hits)
        for path in [self.viewer, self.path, *self.links]:
            with patch.dict(self.previous.routes, {path: "4" * 64}):
                self.assertFalse(self.prepare().hits)

    def test_corrupt_index_cannot_authorize_reuse(self):
        key = self.previous.pointer["detailIndex"]
        self.bucket.objects[f"{PUBLIC}/objects/{key}"] = b"{}"
        with self.assertRaisesRegex(ValueError, "integrity"):
            self.prepare()

    def test_private_and_public_detail_records_cannot_be_exchanged(self):
        key = self.previous.pointer["detailIndex"]
        self.bucket.objects[f"{PREFIX}/objects/{key}"] = self.bucket.objects[f"{PUBLIC}/objects/{key}"]
        details = prepare_details(self.bucket, "test", self.catalog, self.previous, self.preview)
        self.assertFalse(details.hits)
