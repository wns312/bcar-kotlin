import unittest
import test_trade_backfill as cases
import recover_259 as r

class RecoveryTest(unittest.TestCase):
    def test_no_presentation(self):
        car=dict(cases.TradeTest.car,detail=dict(presentationNumber='',registerNumber='123456',modelYear='2021'))
        page=cases.TradeTest.page.replace('222','').replace('</li>', '</li><li><span class="tit">등록번호</span><span class="txt">123456</span></li><li><span class="tit">연식</span><span class="txt">2021년</span></li>',1)
        self.assertIsInstance(r.strict_parse(page.encode(),car),dict)
        for old,new in [('123456','543210'),('2021','2022'),('제시번호','x'),('11가1111','11가2222')]:
            self.assertIsInstance(r.strict_parse(page.replace(old,new).encode(),car),str)

    def test_limits(self):
        self.assertEqual(sum(r.EXPECTED.values()),259)
        with self.assertRaises(RuntimeError): r.select([])
        self.assertTrue(r.held(5,'gojunyong',{'detail':{}}))
        self.assertFalse(r.held(5,'gojunyong',{'detail':{'sourceKey':'carmodoo:jym'}}))
