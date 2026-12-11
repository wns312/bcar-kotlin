import io
import tempfile
import unittest
import zipfile
from pathlib import Path

from geo_attach_inspection_archives import REPORT, SNAPSHOT, attach_archives, sha256


class InspectionArchiveAttachmentTest(unittest.TestCase):
    def test_uses_the_newest_original_and_only_a_zip_for_the_same_original(self):
        old = b"<html>Old report</html>"
        current = b"<html>Current report</html>"
        old_zip = self.snapshot(old)
        current_zip = self.snapshot(current)
        records = [
            self.reference(REPORT, "text/html", old, "2026-12-01T01:00:00Z"),
            self.reference(REPORT, "text/html", current, "2026-12-02T01:00:00Z"),
            self.reference(SNAPSHOT, "application/zip", current_zip, "2026-12-02T01:00:01Z"),
            self.reference(SNAPSHOT, "application/zip", old_zip, "2026-12-03T01:00:00Z"),
        ]
        objects = {row["objectKey"]: body for row, body in zip(records, [old, current, current_zip, old_zip])}
        cars = Cars()
        references = References(records)
        catalog = {"listings": [
            {"sourceListingId": "thebestcar:123", "sourceVehicleNumber": "test-plate", "active": True},
            {"sourceListingId": "thebestcar:456", "sourceVehicleNumber": "test-plate", "active": True},
        ]}

        with tempfile.TemporaryDirectory() as dest:
            assets = Path(dest)
            self.assertEqual(attach_archives(catalog, cars, references, objects.__getitem__, assets), 1)
            report = catalog["listings"][0]["inspectionArchive"]
            self.assertEqual((assets / report["original"]["file"]).read_bytes(), current)
            self.assertEqual((assets / report["snapshot"]["file"]).read_bytes(), current_zip)

        self.assertNotIn("sourceVehicleNumber", catalog["listings"][0])
        self.assertNotIn("inspectionArchive", catalog["listings"][1])
        self.assertEqual(references.filter[":url"], Cars.url)
        self.assertEqual(references.filter[":car"], "test-plate")

    def test_keeps_the_original_when_the_only_zip_contains_an_older_version(self):
        original = b"<html>Newest report</html>"
        snapshot = self.snapshot(b"<html>Older report</html>")
        records = [
            self.reference(REPORT, "text/html", original, "2026-12-06T00:00:00Z"),
            self.reference(SNAPSHOT, "application/zip", snapshot, "2026-12-05T00:00:00Z"),
        ]
        objects = {row["objectKey"]: body for row, body in zip(records, [original, snapshot])}
        listing = {"sourceListingId": "thebestcar:123", "sourceVehicleNumber": "test-plate", "active": True}
        with tempfile.TemporaryDirectory() as dest:
            self.assertEqual(attach_archives({"listings": [listing]}, Cars(), References(records), objects.__getitem__, Path(dest)), 1)
        self.assertIn("original", listing["inspectionArchive"])
        self.assertNotIn("snapshot", listing["inspectionArchive"])

    def test_zip_only_mode_hides_originals_without_a_matching_zip(self):
        current = b"<html>Current report</html>"
        zip_with_old_report = self.snapshot(b"<html>Old report</html>")
        original = self.reference(REPORT, "text/html", current, "2026-12-07T00:00:00Z")
        stale = self.reference(SNAPSHOT, "application/zip", zip_with_old_report, "2026-12-06T00:00:00Z")
        objects = {original["objectKey"]: current, stale["objectKey"]: zip_with_old_report}
        with tempfile.TemporaryDirectory() as dest:
            for rows in ([original], [original, stale]):
                entry = {"sourceListingId": "thebestcar:123", "sourceVehicleNumber": "test-plate", "active": True}
                self.assertEqual(0, attach_archives(
                    {"listings": [entry]}, Cars(), References(rows), objects.__getitem__, Path(dest), snapshots_only=True,
                ))
                self.assertTrue(entry["active"])
                self.assertNotIn("inspectionArchive", entry)
            self.assertEqual([], list(Path(dest).iterdir()))

    @staticmethod
    def reference(kind, mime, body, time):
        digest = sha256(body)
        return {
            "type": kind,
            "contentType": mime,
            "collectedAt": time,
            "sha256": digest,
            "sizeBytes": len(body),
            "objectKey": f"inspection/sha256/{digest[:2]}/{digest}",
        }

    @staticmethod
    def snapshot(body):
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w") as archive:
            archive.writestr("original.html", body)
            archive.writestr("view.html", "<iframe></iframe>")
        return out.getvalue()


class Cars:
    url = "https://ck.carmodoo.com/carCheck/carmodooPrint.do?test=stored-only"

    def get_item(self, **_):
        return {"Item": {"detailPageNum": "123", "isActive": True, "detail": {"carCheckSrc": self.url}}}


class References:
    def __init__(self, rows):
        self.rows = rows

    def query(self, **kwargs):
        self.filter = kwargs["ExpressionAttributeValues"]
        return {"Items": self.rows}
