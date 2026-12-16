import unittest
from trade_backfill import parse, update
from unittest.mock import Mock


class TradeTest(unittest.TestCase):
    car = {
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

    def test_gate_stops_all_sources(self):
        from trade_backfill import SharedPacing
        from unittest.mock import patch

        with patch("trade_backfill.acquire", return_value=False) as gate:
            pacing = SharedPacing()
            self.assertFalse(pacing.permit(None, "jym"))
            self.assertFalse(pacing.permit(None, "pocari"))
            self.assertEqual(gate.call_count, 1)
