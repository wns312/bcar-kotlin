import copy
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from geo_option_review import read_pending, review_options, save_pending, verify_public_options
from geo_preview_release import current_release, publish
from test_geo_refresh_preview import Bucket


def car(pid, title, options):
    return dict(id=pid, company=title.split()[0], title=title, isActive=True, detail={"options": options})


def decide(vehicles, rows, previous=None):
    return review_options({v["id"]: v for v in vehicles}, rows, lambda v: v["id"], previous or {})


class OptionReviewTest(unittest.TestCase):
    def test_cross_model_same_set_normalized_not_merely_same_count(self):
        values = [f"옵션 {i}" for i in range(51)]
        vehicles = [
            car("a", "쉐보레(대우) 더 뉴스파크 LT", values),
            car("b", "스마트이브이 EV Z", [o.replace(" ", "") for o in reversed(values)] + ["옵션0"]),
            car("c", "기아 모닝", values[:-1] + ["루프"]),
        ]
        before = copy.deepcopy(vehicles)
        rows = [dict(publicId=v["id"], options=v["detail"]["options"]) for v in vehicles]
        self.assertEqual({"a", "b"}, set(decide(vehicles, rows)))
        self.assertEqual([True, True, False], [r.get("optionReviewRequired", False) for r in rows])
        self.assertEqual(before, vehicles)

    def test_shared_trim_unknown_grade_and_singletons(self):
        vehicles = [car("a", "기아 모닝 LT", ["a", "b"]), car("b", "기아 모닝 LS", ["a", "b"]),
                    car("c", "기아 미등록차 1", ["c", "d"]), car("d", "기아 미등록차 2", ["c", "d"]),
                    car("e", "기아 모닝", ["열선"]), car("f", "현대 아반떼", ["열선"]),
                    car("g", "기아 모닝", []), car("h", "현대 아반떼", ["없음"])]
        self.assertEqual({}, decide(vehicles, []))
        self.assertEqual({"a", "b", "z"}, set(decide(vehicles + [car("z", "기아 레이", ["a", "b"])], [])))

    def test_peer_outside_public_catalog_sale_and_corrected_seller_options(self):
        vehicles = [car("a", "기아 모닝", ["A", "B"]), car("b", "현대 아반떼", ["b", "a"])]
        rows = [dict(publicId="a", options=["A", "B"])]
        pending = decide(vehicles, rows)
        self.assertTrue(rows[0]["optionReviewRequired"])
        vehicles[1]["isActive"] = False
        self.assertEqual({"a"}, set(decide(vehicles, rows, pending)))
        self.assertFalse(decide(vehicles, rows))
        rows[0]["options"] = ["C", "D"]
        self.assertEqual({}, decide(vehicles, rows, pending))
        self.assertNotIn("optionReviewRequired", rows[0])
        self.assertEqual(["A", "B"], vehicles[0]["detail"]["options"])

    def test_hold_index_is_not_a_public_route_and_is_integrity_checked(self):
        client, prefix = Bucket(), "geo-public/inventory"
        hold = {"v" + "2" * 21: "1" * 64}
        with TemporaryDirectory() as temp:
            path = Path(temp)
            key = save_pending(client, "bucket", prefix, hold)
            publish(client, "bucket", path, prefix=prefix, option_review_index=key)
            release = current_release(client, "bucket", prefix=prefix)
            self.assertNotIn(key, release.routes.values())
            self.assertEqual(hold, read_pending(client, "bucket", release, prefix))
            client.objects[f"{prefix}/objects/{key}"] = b"{}"
            with self.assertRaises(ValueError):
                read_pending(client, "bucket", release, prefix)

    def test_block_release_on_stale_option_labels(self):
        with TemporaryDirectory() as temp:
            path = Path(temp)
            detail = path / "cars/a/index.html"
            detail.parent.mkdir(parents=True)
            rows = [dict(publicId="a", optionReviewRequired=True)]
            for body in ("", '<p data-option-review="pending"></p><ul class="vehicle-options"></ul>'):
                detail.write_text(body)
                with self.assertRaises(ValueError):
                    verify_public_options(path, rows, {"a"}, [])
            detail.write_text('<p data-option-review="pending"></p>')
            verify_public_options(path, rows, {"a"}, [])
