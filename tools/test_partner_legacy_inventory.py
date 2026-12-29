"""Synthetic GEO projections only. No access to AWS, D1 or R2."""
import hashlib
import unittest

from partner_legacy_inventory import prepare_snapshot


FIRST, SECOND = "v" + "a" * 21, "v" + "b" * 21
POINTER = b'{"version":1, "routes":{}, "listingCount":1}'
ROW = {"publicId": FIRST, "registrationNumber": "00 가 0001", "photos": ["hidden"], "seller": "private"}


def snapshot(ids, rows, pointer=POINTER):
    return prepare_snapshot(pointer, ids, {"listings": rows}, generation=1, expires_ms=2_000_000_000_000)


class SnapshotTest(unittest.TestCase):
    def test_only_final_public_ids_and_plates_leave_the_renderer(self):
        result = snapshot([FIRST], [ROW, {"publicId": SECOND}])
        self.assertEqual(result["cars"], [{"publicId": FIRST, "carNumber": "00가0001"}])
        self.assertEqual(result["releaseId"], hashlib.sha256(POINTER).hexdigest())
        self.assertNotIn("private", str(result))

    def test_missing_duplicate_and_ambiguous_vehicles_block_new_generation(self):
        for ids, rows in (([], []), ([FIRST], []), ([FIRST], [ROW, ROW]), ([SECOND], [ROW]),
                          ([FIRST], [dict(ROW, registrationNumber=None)]), ([FIRST, SECOND], [ROW])):
            with self.assertRaises(ValueError):
                snapshot(ids, rows)

    def test_legacy_plate_collisions_are_not_silently_deduplicated(self):
        with self.assertRaises(ValueError):
            snapshot([FIRST, SECOND], [ROW, dict(ROW, publicId=SECOND, registrationNumber="00가0001")],
                     b'{"version":1,"routes":{}}')
