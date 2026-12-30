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

    def test_only_final_broker_disclosure_can_supply_replacement_evidence(self):
        seller = {"trade": "매매알선", "ownerDealer": " 용인 한길자동차 ", "phone": "hidden"}
        row = dict(ROW, seller=seller, presentationNumber="제시-1001", tradeType="매매알선")
        self.assertEqual(snapshot([FIRST], [row])["cars"], [
            {"publicId": FIRST, "carNumber": "00가0001",
             "broker": {"owner": "용인 한길자동차", "presentation": "제시-1001"}}])
        for missing in ({"seller": dict(seller, trade="직접매도")}, {"seller": {}},
                        {"seller": dict(seller, ownerDealer="")}, {"presentationNumber": None},
                        {"presentationNumber": "미확인"}):
            # Unknown and direct sales still block duplicate publication.
            self.assertEqual(snapshot([FIRST], [row | missing])["cars"],
                             [{"publicId": FIRST, "carNumber": "00가0001"}])

    def test_missing_duplicate_and_ambiguous_vehicles_block_new_generation(self):
        for ids, rows in (([], []), ([FIRST], []), ([FIRST], [ROW, ROW]), ([SECOND], [ROW]),
                          ([FIRST], [dict(ROW, registrationNumber=None)]), ([FIRST, SECOND], [ROW])):
            with self.assertRaises(ValueError):
                snapshot(ids, rows)

    def test_legacy_plate_collisions_are_not_silently_deduplicated(self):
        with self.assertRaises(ValueError):
            snapshot([FIRST, SECOND], [ROW, dict(ROW, publicId=SECOND, registrationNumber="00가0001")],
                     b'{"version":1,"routes":{}}')


class OwnerReleaseTest(unittest.TestCase):
    def setUp(self):
        from partner_legacy_inventory import OwnerRelease, MARKET_PREFIX, _digest, _encode
        self.read = {}
        self.start = {"version": 1, "routes": {}, "listingCount": 2}
        self.source = dict(ROW, seller={"trade": "매매알선", "ownerDealer": "첫 상사"},
                           presentationNumber="제시-1001")
        self.direct = dict(ROW, publicId=SECOND, registrationNumber="00가0002", seller={"trade": "직접매도"})
        seed = OwnerRelease({}, self.read.get, 10)
        seed.attach(self.start, [FIRST, SECOND], self.catalog(), self.read.__setitem__)
        release = _digest(_encode(self.start))
        self.request_key = MARKET_PREFIX + "requests/" + release
        self.read[self.request_key] = _encode({"releaseId": release, "offers": [
            {"listingId": "p" + "1"*21, "brokerId": FIRST, "version": 4, "untilMs": 100}
        ]})

    def catalog(self, **overrides):
        return {"listings": [self.source | overrides, self.direct], "reusedInspectionViews": [FIRST, SECOND]}

    def test_private_sync_ignores_queued_requests_but_keeps_completed_transfers(self):
        from partner_legacy_inventory import OwnerRelease
        # No removal during onboarding, even with a real request waiting.
        pending = OwnerRelease(self.start, self.read.get, 50)
        catalog = self.catalog()
        pending.filter(catalog)
        pending.validate(51)
        self.assertEqual(catalog, self.catalog())

        live = OwnerRelease(self.start, self.read.get, 52, allow_transfers=True)
        live.filter(catalog)
        current = {"version": 1, "routes": {}, "listingCount": 1}
        live.attach(current, [SECOND], catalog, self.read.__setitem__)
        paused = OwnerRelease(current, self.read.get, 53)
        refreshed = self.catalog()
        paused.filter(refreshed)
        self.assertEqual(refreshed, {"listings": [self.direct], "reusedInspectionViews": [SECOND]})

    def test_withdrawn_or_expired_plan_prevents_switch(self):
        from partner_legacy_inventory import OwnerRelease
        now = OwnerRelease(self.start, self.read.get, 50, allow_transfers=True)
        catalog = self.catalog()
        now.filter(catalog)
        self.assertEqual(catalog, {"listings": [self.direct], "reusedInspectionViews": [SECOND]})
        now.validate(99)
        with self.assertRaisesRegex(ValueError, "expired"):
            now.validate(100)
        self.read.pop(self.request_key)
        with self.assertRaisesRegex(ValueError, "changed"):
            now.validate(51)

    def test_missing_ledger_stops_refresh_and_different_cycles_are_protected(self):
        from partner_legacy_inventory import OwnerRelease
        for changes in ({"presentationNumber": "제시-1002"}, {"seller": {"trade": "직접매도"}},
                        {"seller": {"trade": "매매알선", "ownerDealer": "다른 상사"}},
                        {"registrationNumber": "00나1000"}):
            offer = OwnerRelease(self.start, self.read.get, 50, allow_transfers=True)
            catalog = self.catalog(**changes)
            offer.filter(catalog)
            self.assertEqual(catalog, self.catalog(**changes))
        with self.assertRaisesRegex(ValueError, "history"):
            OwnerRelease(self.start, {}.get, 100)
