import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError

from geo_indexnow import CUSTOMER_ORIGIN, ENDPOINT, changed_urls, notify_changes
from geo_preview_release import publish
from geo_publish_public import PREFIX
from test_geo_refresh_preview import Bucket


def detail(i):
    return f"cars/v{i:021x}/index.html"


class IndexNowTest(unittest.TestCase):
    def test_only_public_changes_including_withdrawal_and_priced_theme_route(self):
        old = {"index.html": "old", "cars/index.html": "same", detail(1): "removed", detail(2): "old"}
        new = {"1": {"index.html": "new", "cars/index.html": "same", detail(2): "new"},
               "2": {detail(3): "new", "_geo-themes/first-car/index.html": "theme"}}
        for path in ["cars/disclosures/index.html", "admin/index.html", "staff/index.html", "reports/index.html",
                     "/evil.com/index.html", "cars/index.html?q=secret", "_geo-themes/unknown/index.html",
                     "_geo-listings.json", "cars/catalog.json", "photos/car.webp", "assets/index.html"]:
            new["1"][path] = "private"
        expected = ["", "cars/themes/first-car/"] + [detail(i).removesuffix("index.html") for i in [1, 2, 3]]
        self.assertEqual([CUSTOMER_ORIGIN + url for url in expected], changed_urls(old, new, ["first-car"]))

    @patch("geo_indexnow.urlopen")
    def test_batches_and_key_proof(self, send):
        send.return_value.__enter__.return_value.status = 200
        notify_changes({}, {"0": {detail(i): "published" for i in range(10_001)}})
        payloads = []
        for call in send.call_args_list:
            request = call.args[0]
            self.assertEqual(ENDPOINT, request.full_url)
            payload = json.loads(request.data)
            self.assertEqual("chakeycatch.com", payload["host"])
            self.assertEqual(CUSTOMER_ORIGIN + payload["key"] + ".txt", payload["keyLocation"])
            payloads.append(payload["urlList"])
        self.assertEqual([10_000, 1], list(map(len, payloads)))
        self.assertEqual(10_001, len(set(payloads[0] + payloads[1])))

    @patch("geo_indexnow.sleep")
    @patch("geo_indexnow.urlopen")
    def test_retry_transient_errors_but_stop_when_rate_limited(self, send, pause):
        send.side_effect = [TimeoutError(), HTTPError(ENDPOINT, 429, "Rate limit", {}, None)]
        notify_changes({}, {"0": {"index.html": "new"}})
        self.assertEqual(2, send.call_count)
        pause.assert_called_once()

    @patch("geo_indexnow.urlopen")
    def test_no_request_for_unchanged_html(self, send):
        notify_changes({"index.html": "same"}, {"0": {"index.html": "same", "app.js": "new"}})
        send.assert_not_called()

    def test_notify_only_after_successful_switch(self):
        bucket = Bucket()
        callback = Mock()
        with TemporaryDirectory() as root:
            site = Path(root)
            (site / "index.html").write_text("home")
            def publish_site(check=None):
                return publish(bucket, "bucket", site, prefix=PREFIX, before_switch=check, after_switch=callback)
            with self.assertRaises(ValueError):
                publish_site(Mock(side_effect=ValueError("approval changed")))
            callback.assert_not_called()
            self.assertTrue(publish_site())
            self.assertFalse(publish_site())
            callback.assert_called_once()
            self.assertEqual([CUSTOMER_ORIGIN], changed_urls(*callback.call_args.args, themes=[]))
