"""Exercise the real GEO renderer against synthetic inventory and an isolated in-memory R2."""

import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock

from geo_detail_cache import detail_path, prepare_details
from geo_preview_release import PREFIX, current_release, digest, immutable, json_bytes, publish
from geo_publish_public import PREFIX as PUBLIC, verify_inspection_history
from geo_refresh_preview import ORIGIN, stage_reused_reports
from test_geo_refresh_preview import Bucket

ROOT = Path(__file__).resolve().parents[1] / "geo-publisher"
LIB = ROOT / "build/install/geo-publisher/lib"
BUCKET = "staging"


def listing(n):
    pid = f"v{n:021x}"
    source = f"supplier:{n}"
    return {
        "publicId": pid, "active": True, "approvedForPublicDisplay": True,
        "sourceListingId": source, "manufacturer": "기아", "model": "모닝", "priceManwon": 1700,
        "firstRegistration": "2022-07", "modelYear": 2022, "mileageKm": 38000, "body": "경차",
        "fuel": "가솔린", "verifiedAt": "2026-12-03T03:00:00Z", "options": ["열선"],
        "hasSeizure": False, "hasMortgage": False, "registrationNumber": f"테스트-{n}",
        "presentationNumber": f"제시-{n}", "disclosureCheckedAt": "2026-12-18T16:00:00Z",
        "seller": {"trade": "매매알선", "ownerDealer": f"테스트상사{n}"},
        "photos": [{"file": digest(pid.encode()) + ".jpg", "alt": "사진", "approvedForPublicDisplay": True}],
        "inspectionArchive": {
            "sourceListingId": source,
            "original": {"file": "inspection.html", "sha256": "a"*64, "contentType": "text/html"},
            "snapshot": {"file": "inspection.zip", "sha256": digest(pid.encode()), "contentType": "application/zip"},
            "history": {"accident": "없음", "simpleRepair": "없음", "repairs": []},
        },
    }


class StagingTest(unittest.TestCase):
    def check_release(self, prefix):
        storage = Bucket()
        public = prefix == PUBLIC
        rows = [listing(i) for i in range(64)]
        ids = [row["publicId"] for row in rows]
        with TemporaryDirectory() as directory:
            seed = Path(directory)
            viewers = {}
            for pid in ids:
                path = seed / detail_path(pid)
                path.parent.mkdir(parents=True)
                path.write_text(f'<body data-vehicle="{pid}"><details id="inspection-report">'
                                '<div class="inspection-pages"><article class="inspection-sheet">'
                                '<h3>보관된 점검 결과</h3></article></div></details></body>')
                viewers[f"reports/{pid}/index.html"] = immutable(storage, BUCKET, pid.encode(), "text/html")
            publish(storage, BUCKET, seed, report_routes=viewers)
        site = {"baseUrl": "https://chakeycatch.com/" if public else ORIGIN,
                "consultationInbox": True, "analyticsEnabled": True, "business": {"name": "테스트상사"}}

        def build(expected_reads, *, changed_assets=False, cold=False):
            catalog = {"listings": rows, "site": site, "reusedInspectionViews": [r["publicId"] for r in rows]}
            previous = current_release(storage, BUCKET, prefix=prefix)
            preview = current_release(storage, BUCKET)
            details = prepare_details(storage, BUCKET, catalog, previous, preview, prefix=prefix)
            if cold:
                details.hits.clear()
            catalog["reusedDetails"] = sorted(details.hits)
            with TemporaryDirectory() as directory:
                work = Path(directory)
                source, assets, output = work / "catalog.json", work / "assets", work / "site"
                assets.mkdir()
                source.write_bytes(json_bytes(catalog))
                reader = Mock(side_effect=storage.objects.__getitem__)
                stage_reused_reports(catalog, preview, reader, assets)
                self.assertEqual(expected_reads, reader.call_count)
                if changed_assets:
                    (work / "static").mkdir()
                    for name in ("app.js", "styles.css"):
                        (work / "static" / name).write_bytes(
                            (ROOT / "src/main/resources/static" / name).read_bytes() + b"\n/* staging */\n"
                        )
                subprocess.run([
                    "java", "-cp", f"{work}:{LIB}/*", "jyk.bcar.geo.MainKt",
                    "--public-r2" if public else "--private-r2", source, assets, output,
                ], check=True)
                published = set(json.loads((output / "_geo-listings.json").read_bytes()))
                if public:
                    verify_inspection_history(rows, published - details.hits.keys(), output)
                paths, index = details.finish(storage, BUCKET, output, published)
                if cold:
                    # Compare the actual incremental output to a full independent render.
                    self.assertFalse(paths)
                    self.assertEqual(index, previous.pointer["detailIndex"])
                reports = {f"reports/{p}/index.html": viewers[f"reports/{p}/index.html"] for p in published}
                publish(storage, BUCKET, output, previous=previous, prefix=prefix, reused_paths=paths,
                        report_routes=reports, detail_index=index)
                result = current_release(storage, BUCKET, prefix=prefix)
                if cold:
                    self.assertEqual(previous, result)
                return result.routes

        first = build(len(ids))
        changed = build(0, changed_assets=True)
        self.assertNotEqual(first["app.js"], changed["app.js"])
        self.assertNotEqual(first["styles.css"], changed["styles.css"])
        self.assertTrue(all(first[detail_path(pid)] == changed[detail_path(pid)] for pid in ids))
        self.assertEqual(first["reports/" + ids[0] + "/index.html"], changed["reports/" + ids[0] + "/index.html"])
        rows[0]["priceManwon"] += 1
        rows[1]["optionReviewRequired"] = True
        rows.pop()
        revised = build(2, changed_assets=True)
        self.assertNotIn(detail_path(ids[-1]), revised)
        self.assertNotIn(f"reports/{ids[-1]}/index.html", revised)
        self.assertNotEqual(changed[detail_path(ids[0])], revised[detail_path(ids[0])])
        self.assertTrue(all(changed[detail_path(pid)] == revised[detail_path(pid)] for pid in ids[2:-1]))
        body = storage.objects[f"{prefix}/objects/{revised[detail_path(ids[1])]}"].decode()
        self.assertIn('data-option-review="pending"', body)
        self.assertEqual(not public, 'class="vehicle-options"' in body)
        self.assertEqual(not public, '열선' in body)
        build(len(rows), changed_assets=True, cold=True)

    def test_private(self):
        self.check_release(PREFIX)

    def test_public(self):
        self.check_release(PUBLIC)


if __name__ == "__main__":
    unittest.main()
