import unittest
from typing import ClassVar
from unittest.mock import Mock, patch

import trade_chain as chain
from trade_backfill import parse, update


class TradeTest(unittest.TestCase):
    car: ClassVar[dict] = {
        "carNumber": "11가1111",
        "detailPageNum": "111",
        "detail": {"presentationNumber": "222"},
    }
    page = """<div id="detail_box"><div class="carContTop"><li><span class="tit">차량번호</span><span class="txt">11가1111</span></li>
    <li><span class="tit">제시번호</span><span class="txt">222</span></li>
    <li><span class="tit">판매방식/동의여부</span><span class="txt">매매알선<button>도움말<div class="help_cont">판매상사 : 예시상사<br>광고동의여부 : 동의</div></button></span></li></div>
    <div class="seller"><p><span>상사명</span>다른상사</p></div></div>"""

    def test_captured(self):
        for encoding in ("cp949", "utf-8"):
            self.assertEqual(
                parse(self.page.encode(encoding), self.car),
                {"tradeType": "매매알선", "sellingDealer": "예시상사"},
            )
        self.assertEqual(
            parse(self.page.replace("매매알선", "직접매도").encode(), self.car),
            {"tradeType": "직접매도", "sellingDealer": "다른상사"},
        )

    def test_unverified(self):
        for a, b in (
            ("11가1111", "22가2222"),
            ("제시번호", "다른번호"),
            ("예시상사", "개인"),
            ("예시상사", "010-0000-1111"),
            ("매매알선", "기타"),
            ("판매상사", "광고상사"),
            ("예시상사", "없음"),
        ):
            self.assertIsInstance(
                parse(self.page.replace(a, b).encode(), self.car), str
            )

    def test_no_overwrite(self):
        db = Mock()
        self.assertEqual(
            update(
                db,
                dict(self.car, detail={"sellingDealer": "기존상사"}),
                parse(self.page.encode(), self.car),
            ),
            "conflict",
        )
        db.update_item.assert_not_called()

    def test_missing_and_denied_do_not_expose_payloads(self):
        for body, code in [
            ("", "empty"),
            ("접근이 제한됩니다", "restricted"),
            ("삭제된 차량", "removed"),
            ("로그인", "login"),
            ("<script></script>", "no_detail_small"),
        ]:
            self.assertEqual(parse(body.encode(), self.car), code)

    def test_gate_is_local_to_one_source(self):
        from unittest.mock import patch

        from trade_backfill import SharedPacing

        with patch("trade_backfill.acquire", side_effect=[False, True]) as gate:
            pacing = SharedPacing()
            self.assertFalse(pacing.permit(None, "jym"))
            self.assertTrue(pacing.permit(None, "pocari"))
            self.assertEqual(gate.call_count, 2)

    def test_parts_are_disjoint_and_complete(self):
        from trade_backfill import PARTS, SITES, segment

        parts = [segment(site, n) for n in range(PARTS) for site in SITES]
        self.assertEqual(
            sorted(p["Segment"] for p in parts), list(range(PARTS * len(SITES)))
        )
        self.assertEqual({len(parts)}, {p["TotalSegments"] for p in parts})
        for n in [-1, PARTS]:
            with self.assertRaises(ValueError):
                segment("jym", n)

    def test_no_source_requests_for_an_oversized_part(self):
        from trade_backfill import check_size

        self.assertEqual(0, check_size({}))
        self.assertEqual(450, check_size({"jym": range(225), "pocari": range(225)}))
        with self.assertRaises(SystemExit):
            check_size({"jym": range(225), "pocari": range(226)})

    def test_scan_follows_empty_pages_and_pins_part(self):
        from trade_backfill import scan, segment

        db = Mock()
        table = db.Table.return_value
        key = {"carNumber": "key"}
        table.scan.side_effect = [
            {"Items": [], "LastEvaluatedKey": key},
            {"Items": [self.car]},
        ]
        self.assertEqual([self.car], scan(db, "pocari", "apply", 7))
        self.assertEqual(key, table.scan.call_args.kwargs["ExclusiveStartKey"])
        for call in table.scan.call_args_list:
            for k, v in segment("pocari", 7).items():
                self.assertEqual(v, call.kwargs[k])
            self.assertTrue(call.kwargs["ConsistentRead"])

    def test_resume_on_fresh_batch_after_interruption(self):
        from trade_backfill import SharedPacing, run

        for outcome in [
            "ConnectTimeout",
            "ReadTimeout",
            "ConnectionError",
            "empty",
            "no_detail_small",
            "http_429",
            "http_403",
            "restricted",
        ]:
            with (
                self.subTest(outcome=outcome),
                patch("builtins.print"),
                patch("trade_backfill.stopped", return_value=False),
                patch(
                    "trade_backfill.read_page", side_effect=[{}, outcome, outcome]
                ) as read,
                patch("trade_backfill.update", return_value="saved_direct"),
            ):
                pacing = SharedPacing()
                pacing.permit = Mock(return_value=True)
                counts, retry, hold = run(
                    "jym", [self.car] * 5, Mock(), "apply", pacing
                )
                self.assertEqual(
                    read.call_count, 3 if outcome == "no_detail_small" else 2
                )
                self.assertTrue(retry)
                self.assertFalse(pacing.halt.is_set())
                state = chain.initial(35, 59, False)
                chain.advance(
                    state,
                    {"jym": counts, "pocari": {"saved_broker": 10}},
                    ["jym"],
                    {"jym": hold} if hold is not None else {},
                )
                self.assertEqual(
                    (35, ["jym"], 11),
                    (state["todo"][0], state["pending"], state["saved"]),
                )
                if outcome in ("http_403", "restricted", "http_429"):
                    self.assertEqual([], chain.eligible(state, ["jym", "pocari"]))
                    chain.advance(state, {}, ["jym"], {})
                    self.assertEqual({"35": ["jym"]}, state["incomplete"])
                else:
                    self.assertEqual(["jym"], chain.eligible(state, ["jym", "pocari"]))
                    chain.advance(state, {"jym": {"saved_broker": 4}}, [], {})
                    self.assertEqual(15, state["saved"])
                self.assertEqual(36, state["todo"][0])

    def test_control_stops_all(self):
        from trade_backfill import SharedPacing, run

        pacing = SharedPacing()
        with (
            patch("trade_backfill.stopped", return_value=True),
            patch("trade_backfill.read_page") as read,
            patch("builtins.print"),
        ):
            counts, _, _ = run("jym", [self.car], Mock(), "apply", pacing)
        self.assertTrue(pacing.halt.is_set())
        self.assertEqual(counts["stopped"], 1)
        read.assert_not_called()

    def test_backoff_respects_server_window(self):
        from trade_backfill import retry_after

        state = chain.initial(35, 35, False)
        with patch("time.time", return_value=100):
            state["hold"]["jym"] = retry_after("60")
            self.assertEqual(["pocari"], chain.eligible(state, ["jym", "pocari"]))
            self.assertEqual(0, retry_after("bad"))
        with patch("time.time", return_value=161):
            self.assertEqual(["jym"], chain.eligible(state, ["jym"]))

    @patch("builtins.print")
    def test_five_idle_batches_stop_only_affected_site_and_progress_resets(self, _):
        state = chain.initial(35, 59, True)
        self.assertEqual(state["todo"], list(range(35, 60)) + list(range(35)))
        for i in range(9):
            chain.advance(state, {"jym": {"saved_direct": int(i == 3)}}, ["jym"], {})
        self.assertEqual({"35": ["jym"]}, state["incomplete"])
        self.assertEqual(36, state["todo"][0])
        self.assertEqual(["pocari"], chain.eligible(state, ["jym", "pocari"]))

    def test_overflow_requeues_only_affected_source(self):
        from trade_backfill import bound, check_size

        batch, remaining = bound({"jym": range(230), "pocari": range(225)})
        self.assertEqual(450, check_size(batch))
        self.assertEqual({"pocari"}, remaining)

    def test_checkpoint_round_trip_and_missing_history(self):
        import os
        import tempfile
        from pathlib import Path

        with (
            tempfile.TemporaryDirectory() as folder,
            patch.dict(os.environ, {"GITHUB_OUTPUT": str(Path(folder) / "output")}),
        ):
            state = chain.initial(35, 59, True)
            chain.save(state, folder)
            with patch("builtins.print"):
                chain.advance(state, {"jym": {"saved_broker": 10}}, ["jym"], {})
            chain.save(state, folder)
            self.assertEqual(state, chain.load(folder))
            Path(folder, "state-0000.json").unlink()
            with self.assertRaises(RuntimeError):
                chain.load(folder)
