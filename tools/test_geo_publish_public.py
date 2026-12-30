import io
import json
import os
import tempfile
import unittest
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from botocore.exceptions import ClientError
from PIL import Image

from geo_disclosures import checked_liens, report_disclosures, vehicle_options
from geo_attach_inspection_archives import REPORT, SNAPSHOT
from geo_approval_candidates import approved_group_members, prepare_candidates
from geo_preview_release import POINTER, PREFIX as PREVIEW, Release, current_release, digest, fingerprint, publish, switch_release
from geo_publish_public import (
    APPROVALS, NUMBER_FILE, PREFIX, apply_discovery_prices, dealer_source_counts, direct_sale_counts, listing_numbers, listing_trade, prepare_catalog, publish_inventory, read_approvals, trade_details,
)
from geo_refresh_preview import public_listing_id, report_renderer_digest, report_view, stage_reused_reports
from test_geo_refresh_preview import Bucket, car


def checked_car(number, listing):
    vehicle = car(number, listing)
    vehicle["detail"].update(
        options=["열선"], hasSeizure=False, hasMortgage=False, presentationNumber="제시-001",
        disclosureCheckedAt=datetime.now(timezone.utc).isoformat(),
    )
    return vehicle


def verified_view(listing, *_):
    listing["modelYear"] = 2022
    return {"snapshot": {"contentType": "application/zip"}}, None, False, False


FORM = """<table>
<tr><th>② 자동차등록번호</th><td>example-one</td></tr>
<tr><th>③ 연식</th><td colspan="2">2022</td></tr>
<tr><th>⑤ 최초등록일</th><td>2021-12-01</td></tr>
</table>""".encode()


def choices(answer):
    return "".join(
        f'<label><input type="checkbox" {"checked" if value in answer else ""}>{value}</label>'
        for value in ("없음", "있음")
    )


def history_form(accident, simple):
    return FORM + f"""
    <table><tr><th colspan="3">⑫ 사고이력<br>(유의사항 4.참조)</th>
    <td>{choices(accident).replace("<label>", "").replace("</label>", "&nbsp;")}</td>
    <th>단순수리</th><td>{choices(simple)}</td></tr>
    <tr><th>⑬ 교환, 판금 등 이상 부위</th><td>
    <label><img id="accout_2">2.프론트휀더</label>
    <label><img id="accout_4">4.트렁크리드</label>
    <label><img id="accout_6">6.쿼터패널(리어휀다)</label>
    <label><img id="accbone_14">14.필러패널</label>
    </td></tr></table>""".encode()


MARKS = b"""<script>
var ucAccOutCheck = '{"2":"X","4":"W","6":"W","7":"X"}';
var ucAccBoneCheck = '{"14":"W","14A":"1","14B":"1"}';
</script>"""
REPAIRS = [
    {"part": "프론트휀더", "code": "X"},
    {"part": "트렁크리드", "code": "W"},
    {"part": "쿼터패널(리어휀다)", "code": "W"},
    {"part": "필러패널 (A, B)", "code": "W"},
]


class InspectionHistoryTest(unittest.TestCase):
    def test_independent_verdicts_with_or_without_repair_marks(self):
        for accident in ("있음", "없음", "", "있음없음"):
            for simple in ("있음", "없음", "", "없음있음"):
                for marks in (MARKS, b""):
                    with self.subTest(accident=accident, simple=simple, repairs=bool(marks)):
                        _, history = report_disclosures(history_form(accident, simple) + marks, "example-one")
                        self.assertEqual({
                            "accident": accident if accident in ("있음", "없음") else "미확인",
                            "simpleRepair": simple if simple in ("있음", "없음") else "미확인",
                            "repairs": REPAIRS if marks else [],
                        }, history)

    def test_missing_or_ambiguous_fields_never_default_to_absent(self):
        _, history = report_disclosures(FORM, "example-one")
        self.assertEqual({"accident": "미확인", "simpleRepair": "미확인", "repairs": []}, history)
        body = history_form("있음", "없음") + "<tr><th>단순수리</th><td>있음</td></tr>".encode()
        _, history = report_disclosures(body + MARKS, "example-one")
        self.assertEqual("있음", history["accident"])
        self.assertEqual("미확인", history["simpleRepair"])
        self.assertEqual(REPAIRS, history["repairs"])
        self.assertEqual((None, None), report_disclosures(body, "different"))
        self.assertEqual((None, None), report_disclosures(body + FORM, "example-one"))

    def test_invalid_repair_data_cannot_affect_verdicts(self):
        body = history_form("없음", "있음") + MARKS.replace(b'"2"', b'invalid').replace(b'"W"', b'"U"')
        _, history = report_disclosures(body, "example-one")
        self.assertEqual({"accident": "없음", "simpleRepair": "있음", "repairs": []}, history)


class PublicLaunchTest(unittest.TestCase):
    def test_discovery_uses_the_active_customer_price_without_changing_raw_prices(self):
        bucket = Bucket()
        catalog = {"site": {}, "listings": [
            {"manufacturer": "기아", "priceManwon": 960}, {"manufacturer": "BMW", "priceManwon": 2000},
            {"manufacturer": "기타", "priceManwon": 10001},
        ]}
        apply_discovery_prices(bucket, "objects", catalog)
        self.assertEqual(catalog["site"]["marginVersion"], "default")
        self.assertEqual([r["sellingPriceManwon"] for r in catalog["listings"]], [960, 2000, 10001])
        key = "geo-public/margins.json"
        bands = [{"maxPrice": n, "domestic": 45, "imported": 70} for n in (1000, 3000, 5000)]
        bucket.objects[key] = json.dumps({"version": 1, "bands": bands}).encode()
        apply_discovery_prices(bucket, "objects", catalog)
        self.assertEqual(catalog["site"]["marginVersion"], bucket.get_object(key)["ETag"].strip('"'))
        self.assertEqual([r["sellingPriceManwon"] for r in catalog["listings"]], [1005, 2070, 10001])
        self.assertEqual([r["priceManwon"] for r in catalog["listings"]], [960, 2000, 10001])
        bucket.objects[key] = b'{"version":1,"bands":[]}'
        with self.assertRaises(ValueError):
            apply_discovery_prices(bucket, "objects", catalog)

    def test_listing_numbers_reserve_live_and_historical_ids_across_collisions_and_relisting(self):
        storage = Bucket()
        live, sold, new, later = [f"v{n * 9_000_000 - 1:021x}" for n in range(1, 5)]
        history = json.dumps({sold: [[123, "a" * 64]]}).encode()
        storage.objects[f"{PREFIX}/objects/{digest(history)}"] = history
        previous = Release({"history": {"partitions": {"ae": digest(history)}}}, "old", {
            f"cars/{live}/index.html": "b" * 64,
        })
        numbers = listing_numbers(storage, "private", previous, [new, live], {})
        self.assertEqual({live: "9999999", sold: "1000000", new: "1000001"}, numbers)
        self.assertEqual(numbers, listing_numbers(storage, "private", previous, [live, new], {}))

        encoded = json.dumps(numbers, sort_keys=True, separators=(",", ":")).encode()
        storage.objects[f"{PREFIX}/objects/{digest(encoded)}"] = encoded
        previous = Release({}, "new", {NUMBER_FILE: digest(encoded)})
        prior = {"listingNumbers": digest(encoded)}
        for ids in ([later], [sold, new, later], []):
            self.assertEqual({**numbers, **({later: "1000002"} if later in ids else {})},
                             listing_numbers(storage, "private", previous, ids, prior))
        with self.assertRaisesRegex(ValueError, "inconsistent"):
            listing_numbers(storage, "private", Release({}, "new", {}), [live], prior)

    def test_invalid_listing_number_registry_blocks_publication(self):
        storage = Bucket()
        first, second = ["v" + letter * 21 for letter in "ab"]
        for numbers in ({first: "0123456"}, {first: "1234567", second: "1234567"}, {first: 1234567}):
            encoded = json.dumps(numbers).encode()
            storage.objects[f"{PREFIX}/objects/{digest(encoded)}"] = encoded
            with self.assertRaisesRegex(ValueError, "Invalid|Duplicate"):
                listing_numbers(storage, "private", Release({}, "old", {NUMBER_FILE: digest(encoded)}), [], {})

    def test_only_previous_public_detail_hashes_are_retained_off_route(self):
        bucket = Bucket()
        listing = "v" + "a" * 21
        path = f"cars/{listing}/index.html"
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            detail = site / path
            detail.parent.mkdir(parents=True)
            def release(at, text):
                if text is None:
                    detail.unlink(missing_ok=True)
                else:
                    detail.write_text(text)
                with patch("geo_preview_release.time", return_value=at):
                    publish(bucket, "private", site, prefix=PREFIX)
                return current_release(bucket, "private", prefix=PREFIX)

            first = release(1, "original")
            self.assertEqual(first.pointer, release(2, "original").pointer)
            changed = release(3, "changed")
            gone = release(4, None)
            self.assertNotIn(path, gone.routes)
            self.assertEqual(gone.pointer, release(5, None).pointer)
            history = gone.pointer["history"]
            self.assertEqual(1000, history["since"])
            key = history["partitions"][digest(path.encode())[:2]]
            index = json.loads(bucket.objects[f"{PREFIX}/objects/{key}"])
            self.assertEqual([[3000, first.routes[path]], [4000, changed.routes[path]]], index[listing])
            self.assertEqual(1, list(bucket.objects.values()).count(b"original"))
            self.assertEqual(1, list(bucket.objects.values()).count(b"changed"))
            self.assertEqual(history, release(6, "original").pointer["history"])
            publish(bucket, "private", site)
            self.assertNotIn("history", current_release(bucket, "private").pointer)

    def test_disclosures_require_explicit_dated_values_and_unique_report_fields(self):
        now = datetime.now(timezone.utc)
        detail = checked_car("example-one", "111")["detail"]
        detail["disclosureCheckedAt"] = now.isoformat()
        self.assertFalse(checked_liens(detail, now)["hasSeizure"])
        for invalid in (None, "없음", 0):
            self.assertIsNone(checked_liens(dict(detail, hasMortgage=invalid), now))
        for stamp in (None, "", "not a date", "2026-01-01", (now + timedelta(hours=1)).isoformat()):
            self.assertIsNone(checked_liens(dict(detail, disclosureCheckedAt=stamp), now))
        for days in (7, 8, 30, 365):
            with self.subTest(days=days):
                self.assertEqual(checked_liens(detail, now), checked_liens(detail, now + timedelta(days=days)))
        self.assertEqual(["열선"], vehicle_options({"options": ["열선 ", " 열선", ""]}))
        self.assertEqual([], vehicle_options({"options": "열선"}))
        self.assertEqual(["가죽"], vehicle_options(detail, " 가죽, 가죽"))
        self.assertEqual(["없음"], vehicle_options(detail, "없음"))
        for value in ("미확인", "정보 없음", "없음,가죽"):
            self.assertEqual([], vehicle_options(detail, value))
        self.assertEqual({"modelYear": 2022, "firstRegistration": "2021-12"}, report_disclosures(FORM, "example-one")[0])
        self.assertIsNone(report_disclosures(FORM, "different")[0])
        for body in (FORM + FORM, FORM.replace(b"2022", b""), FORM.replace(b"12-01", b"13-01")):
            self.assertIsNone(report_disclosures(body, "example-one")[0])

    def test_only_trades_attributable_to_the_public_dealer_are_shown(self):
        self.assertEqual({}, trade_details({}, "테스트상사"))
        self.assertEqual({}, trade_details({"tradeType": "상담"}, "테스트상사"))
        direct = {"tradeType": "직접매도", "sellingDealer": "테스트상사"}
        self.assertEqual({"trade": "직접매도"}, trade_details(direct, "테스트상사"))
        self.assertEqual({}, trade_details(direct, "다른상사"))
        self.assertEqual({}, trade_details({"tradeType": "직접매도"}, "테스트상사"))
        brokered = {"tradeType": "매매알선", "sellingDealer": "테스트상사"}
        self.assertEqual({}, trade_details(brokered, "테스트상사"))
        for invalid in (None, "", "  ", "-", "미확인", "개인", "개인 판매자", "정보 없음", "미정"):
            self.assertEqual({}, trade_details({"tradeType": "매매알선", "sellingDealer": invalid}, "다른상사"))
        self.assertEqual({"trade": "매매알선", "ownerDealer": "테스트상사"}, trade_details(brokered, "다른상사"))
        self.assertEqual({}, trade_details(brokered, "테스트 상사"))
        self.assertEqual({}, trade_details(brokered, ""))

    def test_home_inventory_breakdown_uses_the_business_and_final_release(self):
        vehicles = {i: {"isActive": i != 3, "detail": {"tradeType": "직접매도", "sellingDealer": name}}
                    for i, name in enumerate(["자사", "자 사", "타사", "자사", "(주)자사"])}
        catalog = {"site": {"business": {"name": "자사"}}, "listings": [
            {"publicId": "a", "seller": {"trade": "직접매도"}},
            {"publicId": "b", "seller": {"trade": "직접매도"}},
            {"publicId": "c", "seller": {"trade": "매매알선"}},
        ]}
        self.assertEqual({
            "source_direct": 4, "matching_business": 2, "corporate_name_variants": 1, "reviewed_and_complete": 2,
            "eligible_direct": 1, "eligible_brokered": 1,
        }, direct_sale_counts(vehicles, catalog, {"b", "c"}))

    def test_dealer_sources_count_mirror_candidates_without_assuming_ownership(self):
        rows = {
            i: {"isActive": i != 4, "detail": {"sourceKey": "carmodoo:jym", "tradeType": trade, "sellingDealer": name}}
            for i, (trade, name) in enumerate([("직접매도", "타사"), ("매매알선", "자 사"), ("매매알선", "㈜자사"),
                                               ("직접매도", "자사"), ("매매알선", "자사")])
        }
        rows[3]["detail"].pop("sourceKey")
        counts = dealer_source_counts(rows, "자사")
        self.assertEqual({"active": 3, "direct": 1, "own_direct": 0, "own_brokered": 1, "name_variants": 1, "collected_own": 0},
                         counts["carmodoo:jym"])
        self.assertEqual(1, counts["unattributed"]["own_direct"])
        self.assertEqual({}, trade_details(rows[1]["detail"], "자사"))

    def test_collector_match_is_revalidated_against_the_current_listing(self):
        vehicle = dict(
            carNumber="12가3456", isActive=True, agency="더베스트 자동차", detailPageNum="12345678",
            detail=dict(tradeType="매매알선", sellingDealer="더베스트자동차", registerNumber="12345678",
                        presentationNumber="등록-123", ownDealer="더베스트자동차"),
        )

        def count(current):
            return dealer_source_counts({1: current}, "더베스트자동차").get("unattributed", {}).get("collected_own", 0)

        self.assertEqual(1, count(vehicle))
        self.assertEqual({"trade": "직접매도"}, listing_trade(vehicle, "더베스트자동차"))
        self.assertEqual({}, listing_trade(vehicle, "다른상사"))
        self.assertEqual("매매알선", vehicle["detail"]["tradeType"])
        for change in (dict(isActive=False), dict(agency="더베스트자동차2"), dict(detailPageNum="98765432")):
            current = dict(vehicle, **change)
            self.assertEqual(0, count(current))
            self.assertEqual({}, listing_trade(current, "더베스트자동차"))
        for change in (dict(tradeType=None), dict(presentationNumber="-"), dict(ownDealer=None),
                       dict(ownDealer="다른상사"), dict(sellingDealer="타사"), dict(registerNumber="2")):
            current = dict(vehicle, detail=dict(vehicle["detail"], **change))
            self.assertEqual(0, count(current))
            self.assertEqual({}, listing_trade(current, "더베스트자동차"))

    def test_missing_business_details_stop_publication(self):
        for key in ("name", "address", "phone", "association", "associationAddress", "associationPhone", "agent", "card"):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "Missing advertiser"):
                prepare_catalog(({}, {}, {}, {}), {}, None, None, b"x" * 32, business={key: " "})

    def test_scheduled_and_manual_publications_include_visit_tracking(self):
        catalog = prepare_catalog(({}, {}, {}, {}), {}, None, None, b"x" * 32)
        self.assertTrue(catalog["site"]["analyticsEnabled"])
        self.assertEqual("경기도자동차매매사업조합", catalog["site"]["business"]["association"])
        self.assertEqual("GC23-00901", catalog["site"]["business"]["card"])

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

    @patch("geo_publish_public.report_view", side_effect=verified_view)
    def test_source_approval_uses_the_reviewed_snapshot_and_pins_the_photos(self, _view):
        bucket = Bucket()
        salt = b"x" * 32
        vehicle = checked_car("example", "333")
        vehicle["detail"].update(tradeType="직접매도", sellingDealer="더베스트자동차")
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
            vehicle.update(agency="더베스트자동차")
            vehicle["detail"].update(tradeType="매매알선", registerNumber="333", ownDealer="더베스트자동차")
            own, = prepare_catalog(inventory("1" * 64), {}, read, assets, salt, grants)["listings"]
            self.assertEqual({"trade": "직접매도"}, own["seller"])
            self.assertEqual(listing["publicId"], own["publicId"])
            self.assertEqual("매매알선", vehicle["detail"]["tradeType"])
            listing["photos"] = [{"file": "2" * 64 + ".jpg"}]
            prepare_candidates(bucket, "private", [listing], groups)
            self.assertEqual([], prepare_catalog(inventory("2" * 64), {}, read, assets, salt, grants)["listings"])
            self.assertEqual(grants, approved_group_members({"thebestcar": reviewed}, read))
            revoked = {listing["publicId"]: {"source": "thebestcar", "photos": []}}
            self.assertEqual([], prepare_catalog(inventory("1" * 64), revoked, read, assets, salt, grants)["listings"])
            vehicle["detail"]["sourceKey"] = "carmodoo:no1-kcar"
            self.assertEqual([], prepare_catalog(inventory("1" * 64), {}, read, assets, salt, grants)["listings"])
            mirror_grants = {"carmodoo:no1-kcar": grants["thebestcar"]}
            mirror, = prepare_catalog(inventory("1" * 64), {}, read, assets, salt, mirror_grants)["listings"]
            self.assertEqual(own["seller"], mirror["seller"])

    @patch("geo_publish_public.report_view", side_effect=verified_view)
    def test_auto_publication_tracks_photo_review_and_honors_withdrawals(self, _view):
        bucket, salt = Bucket(), b"x" * 32
        vehicle = checked_car("example", "333")
        vehicle["detail"].update(tradeType="매매알선", sellingDealer="테스트상사")
        key = ("thebestcar:333", vehicle["carNumber"])
        pid = public_listing_id(vehicle, salt)
        manifest = {"version": 1, "listings": {}, "publicationMode": "eligible"}

        def review(digit):
            listing = {"publicId": pid, "manufacturer": "기아", "model": "모닝", "priceManwon": 700,
                       "photos": [{"file": digit * 64 + ".jpg"}], "approvalSource": "thebestcar"}
            index = prepare_candidates(bucket, "private", [listing], {})
            bucket.objects[POINTER] = json.dumps({"version": 1, "approvalReview": index}).encode()

        def count(digit):
            bucket.objects[APPROVALS] = json.dumps(manifest).encode()
            individual, groups, *_ = read_approvals(bucket, "private")
            members = approved_group_members(groups, bucket.objects.__getitem__)
            photo = {"order": 0, "sourceUrl": "/photo.jpg", "contentType": "image/jpeg",
                     "collectedAt": "2026-12-14T00:00:00Z", "sha256": digit * 64,
                     "objectKey": "assets/sha256/" + digit * 2 + "/" + digit * 64}
            inventory = ({key: vehicle}, {}, {key: [photo]}, {})
            return len(prepare_catalog(inventory, individual, None, None, salt, members)["listings"])

        review("1")
        self.assertEqual(1, count("1"))
        self.assertEqual(0, count("2"))
        review("2")
        self.assertEqual(1, count("2"))
        manifest["listings"][pid] = {"source": "thebestcar", "photos": []}
        review("3")
        self.assertEqual(0, count("3"))
        del manifest["listings"][pid]
        self.assertEqual(1, count("3"))
        vehicle["detail"]["options"] = []
        self.assertEqual(0, count("3"))
        manifest["publicationMode"] = "snapshot"
        vehicle["detail"]["options"] = ["열선"]
        self.assertEqual(0, count("3"))
        manifest["publicationMode"] = "invalid"
        with self.assertRaises(ValueError):
            count("3")

    def test_only_active_listings_with_approved_current_photos_are_projected(self):
        salt = b"x" * 32
        first = checked_car("example-one", "111")
        second = car("example-two", "222")
        first["detail"]["images"].append("/new-photo.jpg")
        first["detail"].update(tradeType="매매알선", sellingDealer="테스트상사")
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
            self.assertEqual([], prepare_catalog(inventory, approvals, None, Path(assets), salt)["listings"])
            with patch("geo_publish_public.report_view", side_effect=verified_view):
                listing, = prepare_catalog(inventory, approvals, None, Path(assets), salt)["listings"]
            self.assertEqual([f"{approved}.jpg"], [photo["file"] for photo in listing["photos"]])
            self.assertNotIn("sourceVehicleNumber", listing)
            self.assertIn("inspectionArchive", listing)
            first["isActive"] = False
            self.assertEqual([], prepare_catalog(inventory, approvals, None, Path(assets), salt)["listings"])

    def test_reused_inspections_are_read_from_the_pinned_preview_and_verified_before_rendering(self):
        public_id = "v" + "a" * 21
        body = b"preview detail"
        key = fingerprint(body, "text/html; charset=utf-8")
        preview = Release({}, None, {f"cars/{public_id}/index.html": key})
        storage = {f"{PREVIEW}/objects/{key}": body}
        with tempfile.TemporaryDirectory() as directory:
            assets = Path(directory)
            stage_reused_reports({"reusedInspectionViews": []}, preview, None, assets)
            catalog = {"reusedInspectionViews": [public_id]}
            stage_reused_reports(catalog, preview, storage.__getitem__, assets)
            self.assertEqual(body, (assets / f"preview-{public_id}.html").read_bytes())
            with self.assertRaisesRegex(ValueError, "integrity"):
                stage_reused_reports(catalog, preview, lambda _: b"tampered", assets)

    def test_public_report_follows_listing_approval_and_only_reuses_the_current_verified_zip(self):
        def archive_row(kind, body, date, content_type):
            fingerprint = digest(body)
            return {"type": kind, "sha256": fingerprint, "collectedAt": date, "sizeBytes": len(body),
                    "contentType": content_type, "objectKey": f"inspection/sha256/{fingerprint[:2]}/{fingerprint}"}

        original_body = history_form("없음", "있음") + MARKS
        original = archive_row(REPORT, original_body, "1", "text/html")
        bundle = io.BytesIO()
        with zipfile.ZipFile(bundle, "w") as archive:
            archive.writestr("original.html", original_body)
            archive.writestr("view.html", '<iframe sandbox srcdoc="view"></iframe>')
        snapshot_body = bundle.getvalue()
        snapshot = archive_row(SNAPSHOT, snapshot_body, "1", "application/zip")
        storage = {original["objectKey"]: original_body, snapshot["objectKey"]: snapshot_body}
        salt = b"x" * 32
        vehicle = checked_car("example-one", "111")
        vehicle["detail"]["hasAccident"] = "유사고"
        key = ("thebestcar:111", vehicle["carNumber"])
        public_id = public_listing_id(vehicle, salt)
        photo = {"order": 0, "sourceUrl": "/photo.jpg", "sha256": "1" * 64, "contentType": "image/jpeg",
                 "objectKey": "assets/sha256/11/" + "1" * 64, "collectedAt": "2026-12-13T00:00:00Z"}
        approval = {public_id: {"photos": [photo["sha256"]]}}
        rows = [original, snapshot]
        view_path = f"reports/{public_id}/index.html"
        detail_path = f"cars/{public_id}/index.html"
        preview = Release({}, None, {view_path: "d" * 64, detail_path: "c" * 64})
        with tempfile.TemporaryDirectory() as directory:
            assets = Path(directory)
            def catalog(references, grants=approval, reader=storage.__getitem__, cache=None, sellers=None):
                inventory = ({key: vehicle}, {}, {key: [photo]}, {key: references})
                return prepare_catalog(inventory, grants, reader, assets, salt, preview=preview, cached=cache, sellers=sellers)

            self.assertEqual([], catalog(rows, grants={}, reader=None)["listings"])
            self.assertEqual([], catalog([original])["listings"])
            self.assertEqual([], catalog([snapshot])["listings"])
            vehicle["detail"].update(presentationNumber="제시-001", hasSeizure=False, hasMortgage=True)
            seller = {"source": "thebestcar", "fields": {"agent": "이전 담당자", "trade": "직접매도", "options": "내비,열선"}}
            with patch("geo_publish_public.report_view") as verify:
                for fields in ({}, {"tradeType": "매매알선"}, {"tradeType": "직접매도", "sellingDealer": "다른상사"}):
                    vehicle["detail"].update(fields)
                    self.assertEqual([], catalog(rows, sellers={public_id: seller})["listings"])
                verify.assert_not_called()
            observed = datetime.now(timezone.utc) - timedelta(days=15)
            vehicle["detail"].update(tradeType="매매알선", sellingDealer="테스트상사",
                                     disclosureCheckedAt=observed.astimezone(timezone(timedelta(hours=9))).isoformat())
            with_seller, = catalog(rows, sellers={public_id: seller})["listings"]
            self.assertEqual(observed.isoformat(), with_seller["disclosureCheckedAt"])
            self.assertEqual("제시-001", with_seller["presentationNumber"])
            self.assertFalse(with_seller["hasSeizure"])
            self.assertTrue(with_seller["hasMortgage"])
            self.assertEqual({"trade": "매매알선", "ownerDealer": "테스트상사"}, with_seller["seller"])
            self.assertEqual(["내비", "열선"], with_seller["options"])
            seller["source"] = "carmodoo:other"
            other = catalog(rows, sellers={public_id: seller})["listings"][0]
            self.assertEqual(["열선"], other["options"])
            self.assertEqual(2022, other["modelYear"])
            self.assertEqual("2021-12", other["firstRegistration"])
            for invalid in ("", " ", "-", "미확인", None):
                vehicle["detail"]["presentationNumber"] = invalid
                self.assertEqual([], catalog(rows)["listings"])
            vehicle["detail"]["presentationNumber"] = "제시-001"
            for key_to_remove in ("presentationNumber", "hasMortgage", "hasSeizure", "options", "disclosureCheckedAt"):
                value = vehicle["detail"].pop(key_to_remove)
                self.assertEqual([], catalog(rows)["listings"])
                vehicle["detail"][key_to_remove] = value
            self.assertEqual(with_seller["seller"], other["seller"])
            fresh = catalog(rows)
            listing, = fresh["listings"]
            self.assertNotIn("hasAccident", listing)
            self.assertEqual("유사고", vehicle["detail"]["hasAccident"])
            self.assertEqual({"accident": "없음", "simpleRepair": "있음", "repairs": REPAIRS},
                             listing["inspectionArchive"]["history"])
            self.assertEqual(original_body, (assets / (original["sha256"] + ".html")).read_bytes())
            self.assertEqual(snapshot["sha256"], listing["inspectionArchive"]["snapshot"]["sha256"])
            self.assertEqual([], fresh["reusedInspectionViews"])
            self.assertEqual(snapshot_body, (assets / (snapshot["sha256"] + ".zip")).read_bytes())

            raw = dict(listing, sourceVehicleNumber=vehicle["carNumber"])
            archive, fingerprint, _, _ = report_view(raw, rows, storage.__getitem__, assets, report_renderer_digest(), None, {})
            old_archive = {k: v for k, v in archive.items() if k != "history"}
            cache = {public_id: {"fingerprint": fingerprint, "archive": old_archive,
                                 "registration": {"modelYear": 2022, "firstRegistration": "2021-12"}}}
            legacy = catalog(rows, reader={original["objectKey"]: original_body}.__getitem__, cache=cache)
            self.assertEqual(fresh["listings"], legacy["listings"])
            self.assertNotIn("history", old_archive)
            cache[public_id]["archive"] = archive
            cache[public_id]["registration"] = None
            self.assertEqual([], catalog(rows, reader=None, cache=cache)["listings"])
            cache[public_id]["registration"] = {"modelYear": 2022, "firstRegistration": "2021-12"}
            reused = catalog(rows, reader=None, cache=cache)
            self.assertEqual([public_id], reused["reusedInspectionViews"])
            self.assertEqual(fresh["listings"], reused["listings"])
            vehicle["detail"].pop("sellingDealer")
            incomplete = catalog(rows, reader=None, cache=cache)
            self.assertEqual([], incomplete["listings"])
            self.assertEqual([], incomplete["reusedInspectionViews"])
            vehicle["detail"]["sellingDealer"] = "테스트상사"
            self.assertEqual([], catalog(rows, grants={public_id: {"photos": []}}, reader=None, cache=cache)["listings"])
            self.assertEqual([], catalog([original], reader=None, cache=cache)["listings"])
            latest = archive_row(REPORT, b"new private original", "3", "text/html")
            storage[latest["objectKey"]] = b"new private original"
            self.assertEqual([], catalog(rows + [latest], cache=cache)["listings"])
            del preview.routes[detail_path]
            self.assertEqual([], catalog(rows, cache=cache)["reusedInspectionViews"])
            preview.routes.clear()
            self.assertEqual([], catalog(rows, cache=cache)["reusedInspectionViews"])
            storage[snapshot["objectKey"]] = b"broken data"
            self.assertEqual([], catalog(rows)["listings"])
            vehicle["isActive"] = False
            self.assertEqual([], catalog(rows, reader=None)["listings"])

    def test_dry_run_never_creates_keys_progress_or_releases(self):
        from geo_preview_release import ID_KEY
        storage = Bucket()
        storage.objects[APPROVALS] = b'{"version":1,"listings":{}}'
        args = SimpleNamespace(dry_run=True)
        notify = Mock()
        before = storage.objects.copy()
        with self.assertRaisesRegex(ValueError, "ID key"):
            publish_inventory(args, storage, "private", after_switch=notify)
        notify.assert_not_called()
        self.assertEqual(before, storage.objects)
        storage.objects[ID_KEY] = b"a" * 32
        before = storage.objects.copy()

        def render(command, **_):
            site = Path(command[-1].split('"')[-2])
            site.mkdir()
            (site / "_geo-listings.json").write_text("[]")

        with patch("geo_publish_public.subprocess.run", side_effect=render):
            self.assertEqual(0, publish_inventory(args, storage, "private", after_switch=notify))
        notify.assert_not_called()
        self.assertEqual(before, storage.objects)

    def test_only_rendered_listings_keep_photo_routes_and_mismatched_viewers_block_release(self):
        storage = Bucket()
        business = {"name": "테스트 상사"}
        storage.objects[APPROVALS] = json.dumps({"version": 1, "listings": {}, "business": business}).encode()
        ids = ["v" + ch * 21 for ch in "ab"]
        buffer = io.BytesIO()
        Image.new("RGB", (4, 4), "red").save(buffer, "JPEG")
        photo_bytes = buffer.getvalue()
        fingerprint = digest(photo_bytes)
        storage.objects[f"assets/sha256/{fingerprint[:2]}/{fingerprint}"] = photo_bytes
        photos = [fingerprint + ".jpg", "b" * 64 + ".jpg"]
        held_viewer = f"reports/{ids[1]}/index.html"
        with tempfile.TemporaryDirectory() as directory:
            preview = Path(directory) / "cars" / ids[1] / "index.html"
            preview.parent.mkdir(parents=True)
            preview.write_text("pinned detail")
            publish(storage, "private", Path(directory), report_routes={held_viewer: "c" * 64})
        catalog = {"site": {"business": business}, "reusedInspectionViews": ids[1:], "listings": [
            {"publicId": key, "manufacturer": "기아", "priceManwon": 960, "seller": {"trade": "직접매도"},
             "inspectionArchive": {"history": {"accident": "없음", "simpleRepair": "있음", "repairs": [{"part": "후드", "code": "X"}]}},
             "photos": [{"file": photo, "approvedForPublicDisplay": True}]} for key, photo in zip(ids, photos)
        ]}

        def render(command, **_):
            site = Path(command[-1].split('"')[-2])
            profile = json.loads((site.parent / "catalog.json").read_text())["site"]["business"]
            self.assertEqual(business["name"], profile["name"])

            site.mkdir()
            (site / "index.html").write_text(f'<img src="./photos/{photos[0]}">')
            (site / "cars").mkdir()
            (site / "cars/index.html").write_text("inventory")
            (site / "_geo-listings.json").write_text(json.dumps(ids[:1]))
            (site / "cars" / ids[0]).mkdir()
            (site / "cars" / ids[0] / "index.html").write_text(
                f'<h2 id="history-title">성능기록부 기준</h2><dt>사고이력</dt><dd>{accident}</dd>'
                '<dt>단순수리</dt><dd>있음</dd><li>후드 · 교환 (X)</li>'
            )
            if with_viewer:
                viewer = site / "reports" / ids[0] / "index.html"
                viewer.parent.mkdir(parents=True)
                viewer.write_text("verified")

        with patch("geo_publish_public.prepare_catalog", return_value=catalog), patch(
            "geo_publish_public.subprocess.run", side_effect=render,
        ):
            accident = "있음"
            with_viewer = False
            with self.assertRaisesRegex(ValueError, "verified ZIP viewer"):
                publish_inventory(None, storage, "private")
            self.assertNotIn(f"{PREFIX}/current.json", storage.objects)
            with_viewer = True
            with self.assertRaisesRegex(ValueError, "inspection summary"):
                publish_inventory(None, storage, "private")
            self.assertNotIn(f"{PREFIX}/current.json", storage.objects)
            accident = "없음"
            publish_inventory(None, storage, "private")
        release = current_release(storage, "private", prefix=PREFIX)
        self.assertEqual(1, release.pointer["listingCount"])
        self.assertIn(NUMBER_FILE, release.routes)
        self.assertIn("photos/" + photos[0], release.routes)
        self.assertNotIn("photos/" + photos[1], release.routes)
        self.assertNotIn(held_viewer, release.routes)
        self.assertIn(held_viewer, current_release(storage, "private").routes)
        self.assertIn(f"photos/cards-v1/{fingerprint}.webp", release.routes)
        self.assertNotIn(f"photos/cards-v1/{'b' * 64}.webp", release.routes)

        # Bootstrap private matching from the final renderer IDs only. Keep
        # it off customer routes, even on subsequent manual publications.
        catalog["listings"][0]["registrationNumber"] = "00가1001"
        with patch("geo_publish_public.prepare_catalog", return_value=catalog), patch(
            "geo_publish_public.subprocess.run", side_effect=render,
        ):
            with patch.dict(os.environ, GEO_SHOP_SYNC_ENABLED="true", GEO_SHOP_MARKET_ENABLED="false"):
                publish_inventory(None, storage, "private")
            active = current_release(storage, "private", prefix=PREFIX)
            key = active.pointer["ownerInventory"]
            body = storage.objects["geo-private/owner-market/" + key]
            self.assertEqual(digest(body), key)
            self.assertEqual(json.loads(body)["cars"], [{"publicId": ids[0], "carNumber": "00가1001"}])
            self.assertNotIn(key, active.routes.values())
            publish_inventory(None, storage, "private")
            self.assertEqual(current_release(storage, "private", prefix=PREFIX).pointer, active.pointer)

    def test_public_themes_are_never_served_by_a_legacy_unpriced_car_route(self):
        storage = Bucket()
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            theme = site / "cars/themes/first-car/index.html"
            theme.parent.mkdir(parents=True)
            theme.write_text("private HTML with original prices")
            publish(storage, "private", site, prefix=PREFIX)
            release = current_release(storage, "private", prefix=PREFIX)
            self.assertIn("_geo-themes/first-car/index.html", release.routes)
            self.assertNotIn("cars/themes/first-car/index.html", release.routes)

    def test_fresh_reports_and_pinned_reports_share_only_immutable_viewer_files(self):
        bucket = Bucket()
        report = "reports/v" + "a" * 21 + "/index.html"
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            viewer = site / report
            viewer.parent.mkdir(parents=True)
            viewer.write_text("sandboxed document")
            publish(bucket, "private", site, prefix=PREFIX)
            routes = current_release(bucket, "private", prefix=PREFIX).routes
            self.assertEqual(b"sandboxed document", bucket.objects[f"{PREVIEW}/objects/{routes[report]}"])
            self.assertNotIn(f"{PREFIX}/objects/{routes[report]}", bucket.objects)
            self.assertNotIn(POINTER, bucket.objects)
            viewer.unlink()
            publish(bucket, "private", site, prefix=PREFIX, report_routes=routes)
            self.assertEqual(routes, current_release(bucket, "private", prefix=PREFIX).routes)
            publish(bucket, "private", site, prefix=PREFIX)
            self.assertNotIn(report, current_release(bucket, "private", prefix=PREFIX).routes)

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
