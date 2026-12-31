import os
import unittest
from unittest.mock import patch

import geo_refresh_all
import geo_publish_public
import geo_refresh_preview
from geo_preview_release import POINTER
from test_geo_refresh_preview import Bucket


class RefreshAllTest(unittest.TestCase):
    def test_publishers_share_only_the_current_builds_inventory(self):
        bucket = Bucket()
        bucket.objects[geo_publish_public.APPROVALS] = (
            b'{"version":1,"listings":{"vaaaaaaaaaaaaaaaaaaaaa":{"photos":[]}}}'
        )
        storage = (None, None, bucket, "private")

        def render(mode, source, assets, site):
            site.mkdir()
            (site / "_geo-listings.json").write_text("[]")

        with (
            patch.dict(os.environ, GEO_APPROVAL_REVISION=""),
            patch.object(geo_refresh_preview, "scan_live_inventory", return_value=({}, {}, {}, {})) as scan,
            patch.object(geo_publish_public, "connect_storage", return_value=storage),
            patch.object(geo_refresh_preview, "connect_storage", return_value=storage),
            patch.object(geo_publish_public, "notify_changes"),
            patch("geo_publisher.render", side_effect=render) as render_site,
            patch.object(bucket, "put_object", wraps=bucket.put_object) as put,
        ):
            geo_refresh_all.main()
            scan.assert_called_once_with("bcar-prod-cars", "bcar-prod-asset-references", "ap-northeast-2")
            self.assertIn(POINTER, bucket.objects)
            self.assertIn(f"{geo_publish_public.PREFIX}/current.json", bucket.objects)
            put.reset_mock()
            geo_refresh_all.main()
            self.assertEqual(2, scan.call_count)
            self.assertEqual(["--public-r2", "--private-r2"], [call.args[0] for call in render_site.call_args_list])
            put.assert_not_called()

    def test_public_failure_still_attempts_preview_and_fails_the_build(self):
        with patch.object(geo_publish_public, "main", side_effect=RuntimeError("public error")), \
                patch.object(geo_refresh_preview, "main") as preview:
            with self.assertRaisesRegex(RuntimeError, "public error"):
                geo_refresh_all.main()
            preview.assert_called_once()

    def test_preview_failure_fails_the_build(self):
        with patch.object(geo_publish_public, "main"), \
                patch.object(geo_refresh_preview, "main", side_effect=RuntimeError("preview error")):
            with self.assertRaisesRegex(RuntimeError, "preview error"):
                geo_refresh_all.main()
