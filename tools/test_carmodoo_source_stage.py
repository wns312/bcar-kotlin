from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from carmodoo_source_stage import DETAIL, SITES, observation, save_manifest, stage


PHOTO = "https://image.carmodoo.com/data/vehicle/cmcar_0.jpg"
REPORT = "https://ck.carmodoo.com/carCheck/carmodooPrint.do?checkNum=fixture"
RAW = f"""
<div id="detail_box">
  <div class="carContTop"><ul><li><span class="tit">차량번호</span><span class="txt">12가1234</span></li></ul></div>
  <img name="small_img_0" src="{PHOTO}__THUM">
  <img name="small_img_1" src="">
  <iframe src="{REPORT}"></iframe>
</div>
"""


class SourceStageTest(unittest.TestCase):
    def test_stages_a_public_listing_and_rejects_cross_site_links(self):
        site = SITES["gyeonggicar"].origin
        public = """
<a href="/car/carView.html?m_no=12">listed</a>
<a href="https://fake.invalid/car/carView.html?m_no=99">other site</a>
"""
        calls = {
            site + "/car/carList.html?cho=1&page=2":
                'var p_url = "_inc_carList.html"; var p_data = "page=2&cho=1";',
            site + "/car/_inc_carList.html?page=2&cho=1": public,
            site + DETAIL + "?m_no=12": RAW,
        }
        count, listings = stage("gyeonggicar", 3, lambda url: (url, calls[url]), page=2)
        self.assertEqual(1, count)
        self.assertEqual("gyeonggicar:12", listings[0]["sourceListingId"])
        self.assertEqual([PHOTO], listings[0]["photoUrls"])
        self.assertEqual(REPORT, listings[0]["inspectionReportUrl"])

    def test_does_not_stage_sold_cars_or_unrelated_inspection_links(self):
        source = SITES["gyeonggicar"]
        detail = source.origin + DETAIL + "?m_no=12"
        self.assertIsNone(observation("gyeonggicar", source, "12", detail, RAW.replace("12가1234", "판매 완료")))
        self.assertIsNone(observation("gyeonggicar", source, "12", detail, RAW.replace("ck.carmodoo.com", "fake.invalid")))

    def test_accepts_one_official_report_next_to_the_main_details(self):
        source = SITES["suwoncar"]
        detail = source.origin + DETAIL + "?m_no=12"
        frame = f'<iframe src="{REPORT}"></iframe>'
        outside = RAW.replace(frame, "") + frame
        self.assertEqual(REPORT, observation("suwoncar", source, "12", detail, outside)["inspectionReportUrl"])
        self.assertIsNone(observation("suwoncar", source, "12", detail, outside + frame))

    def test_saves_internal_manifests_with_private_permissions(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "stage.json"
            save_manifest(path, "gyeonggicar", [{"sourceListingId": "gyeonggicar:12"}])
            self.assertEqual(0o600, path.stat().st_mode & 0o777)
            with self.assertRaises(FileExistsError):
                save_manifest(path, "suwoncar", [])
            self.assertIn("gyeonggicar:12", path.read_text())


if __name__ == "__main__":
    unittest.main()
