package jyk.bcar.automation.job.act.sources.detail

import jyk.bcar.automation.job.act.sources.CharSet
import jyk.bcar.port.TakeoverListing
import kotlinx.coroutines.test.runTest
import org.jsoup.Jsoup
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class DetailExtractorTest {
    private val extractor = DetailExtractor()

    @Test
    fun parseDetailBox() = runTest {
        val detail = extractor.doAct(
            DetailExtractorRequest(
                htmlBytes = detailHtml().toByteArray(Charsets.UTF_8),
                charSet = CharSet.UTF_8,
                baseUri = "http://thebestcar.kr",
            ),
        )

        assertEquals("대형", detail.category)
        assertEquals(2970, detail.displacement)
        assertEquals("2019-03", detail.modelYear)
        assertEquals(123456, detail.mileage)
        assertEquals("검정", detail.color)
        assertEquals("오토", detail.gearBox)
        assertEquals("경유", detail.fuelType)
        assertEquals("제시123", detail.presentationNumber)
        assertEquals("무사고", detail.hasAccident)
        assertEquals("등록-77", detail.registerNumber)
        assertEquals("2025-02-01", detail.presentationsDate)
        assertEquals(true, detail.hasSeizure)
        assertEquals(false, detail.hasMortgage)
        assertEquals("https://check.example.com/report/123", detail.carCheckSrc)
        assertEquals(listOf("/upload/car1.jpg", "https://cdn.example.com/car2.jpg", "/upload/car3.jpg", "/upload/car4.jpg"), detail.images)
    }

    @Test
    fun rejectTakeoverListing() {
        // 2026-09-24 prod 상세 원문에서 확인한 네 가지 표기. 표시가는 차값이 아니라 월 납입금이다
        val wordings = listOf(
            "2023 BMW i4 eDrive40 리스/렌트 승계차량, 조건은 엔카에서 확인",
            "벤츠 CLE 200 쿠페 위 차량은 신한카드 리스차량입니다. 상세내용 엔카참고",
            "벤츠 마이바흐 S680 4매틱 운용리스보증금사천 월259만원 선납금3500만원",
            "제네시스 뉴 GV80 2.5 가솔린 AWD 기본형 위 차량은 신한카드 장기렌트 차량입니다.",
        )

        wordings.forEach { wording ->
            val html = detailHtml().replace(
                "<div id=\"detail_box\">",
                "<h2>$wording</h2><div id=\"detail_box\">",
            )
            assertThrows(TakeoverListing::class.java, {
                runTest {
                    extractor.doAct(
                        DetailExtractorRequest(html.toByteArray(Charsets.UTF_8), CharSet.UTF_8, "http://thebestcar.kr"),
                    )
                }
            }, wording)
        }
    }

    @Test
    fun keepListingWhenNavigationMentionsLease() = runTest {
        // 소스 네비게이션에 "상담리스트"가 있다. `리스`만 보고 거르면 모든 매물이 빠진다
        val html = detailHtml().replace(
            "<div id=\"detail_box\">",
            "<nav>내차팔기 내차사기 구입상담 상담리스트 매매가이드</nav><div id=\"detail_box\">",
        )

        val detail = extractor.doAct(
            DetailExtractorRequest(html.toByteArray(Charsets.UTF_8), CharSet.UTF_8, "http://thebestcar.kr"),
        )

        assertEquals("2019-03", detail.modelYear)
    }

    @Test
    fun keepListingWhenTakeoverWordingDiffers() = runTest {
        // 2026-09-24 prod 원문 확인: 표기가 아예 없는데 가격이 월 납입금인 매물이 17건 남아 있다.
        // "인수"·"월 납입"만으로 거르면 정상 매물까지 빠지므로 통과가 의도된 동작이다
        val html = detailHtml().replace(
            "<div id=\"detail_box\">",
            "<h2>2024 벤츠 마이바흐 S680 월 납입금 문의, 인수 가능</h2><div id=\"detail_box\">",
        )

        val detail = extractor.doAct(
            DetailExtractorRequest(html.toByteArray(Charsets.UTF_8), CharSet.UTF_8, "http://thebestcar.kr"),
        )

        assertEquals("2019-03", detail.modelYear)
    }

    @Test
    fun throwWhenDetailBoxMissing() {
        val exception = assertThrows(IllegalArgumentException::class.java) {
            runTest {
                extractor.doAct(
                    DetailExtractorRequest(
                        htmlBytes = "<html><body>no detail box</body></html>".toByteArray(Charsets.UTF_8),
                        charSet = CharSet.UTF_8,
                        baseUri = "http://thebestcar.kr",
                    ),
                )
            }
        }

        assertTrue(exception.message?.contains("missing #detail_box") == true)
    }

    @Test
    fun readsBrokerageFromTheLabeledRowOnly() {
        val html = detailHtml().replace(
            "</ul>",
            """
            <li><span class="tit">판매방식 / 동의여부</span>
            <span class="txt">매매알선<button>도움말<div class="help_cont">판매상사 : (주)예시카<br>
            광고동의여부 : 동의</div></button></span></li></ul>
            """.trimIndent(),
        )
        val result = extractor.extract(Jsoup.parse(html))
        assertEquals("매매알선", result.tradeType)
        assertEquals("(주)예시카", result.sellingDealer)
        for (invalid in listOf("개인", "개인 판매자", "예시상사 010-0000-0000")) {
            assertEquals(null, extractor.extract(Jsoup.parse(html.replace("(주)예시카", invalid))).sellingDealer)
        }
        assertEquals(null, extractor.extract(Jsoup.parse(html.replace("매매알선", "미정"))).tradeType)
        assertEquals(null, extractor.extract(Jsoup.parse(html.replace("판매방식 / 동의여부", "설명"))).tradeType)
        assertEquals(null, extractor.extract(Jsoup.parse(detailHtml())).tradeType)
    }

    @Test
    fun directSalesRetainTheAdvertisingBusinessForPublisherMatching() {
        val html = detailHtml().replace(
            "</ul>",
            """
            <li><span class="tit">매매유형</span><span class="txt">직접매도</span></li></ul>
            <div class="seller"><p><span>상사명</span><span>예시상사</span></p></div>
            """.trimIndent(),
        )
        val result = extractor.extract(Jsoup.parse(html))
        assertEquals("직접매도", result.tradeType)
        assertEquals("예시상사", result.sellingDealer)
    }

    @Test
    fun onlyExplicitLienValuesAreBooleans() {
        for ((source, seizure, mortgage) in listOf(
            Triple("없음 / 있음", false, true),
            Triple("있음/없음", true, false),
            Triple("미확인 / 없음", null, false),
            Triple("있음 /", true, null),
            Triple("없음", null, null),
            Triple("없음 / 없음 / 있음", null, null),
            Triple("", null, null),
        )) {
            val row = extractor.extract(Jsoup.parse(detailHtml().replace("있음 / 없음", source)))
            assertEquals(seizure, row.hasSeizure)
            assertEquals(mortgage, row.hasMortgage)
            assertTrue(row.disclosureCheckedAt != null)
        }
        val changed = extractor.extract(Jsoup.parse(detailHtml().replace("압류 / 저당", "저당 / 압류")))
        assertEquals(null, changed.hasSeizure)
        assertEquals(null, changed.hasMortgage)
    }

    @Test
    fun readsOnlyCheckedVehicleOptionsAndChecksIdentity() {
        val html = detailHtml().replace(
            "<div id=\"detail_box\">",
            """
            <div id="detail_box">
              <img src="/checkbox_checked.gif"><span>광고</span>
              <table class="detail_category"><tr><td>
                <img src="/images/sub/checkbox_nochecked.gif"><span>선루프</span><br>
                <img src="/images/sub/checkbox_checked.gif"><span> 열선 </span><br>
                <img src="/images/sub/checkbox_checked.gif"><span>열선</span>
              </td><td><img src="/images/sub/checkbox_checked.gif?v=1"><span>후방 카메라</span></td></tr></table>
            """.trimIndent(),
        )
        val detail = extractor.extract(Jsoup.parse(html), "99가 1234")
        assertEquals(listOf("열선", "후방 카메라"), detail.options)
        assertTrue(extractor.extract(Jsoup.parse(html.replace("checkbox_checked", "unknown"))).options.isEmpty())
        assertThrows(IllegalArgumentException::class.java) { extractor.extract(Jsoup.parse(html), "11나1234") }
    }

    @Test
    fun distinguishesUncheckedOptionsFromAnUnrecognizedOrIncompleteSource() {
        val cols = listOf(15, 20, 24, 21).mapIndexed { col, count ->
            (1..count).joinToString("<br>", "<td>", "</td>") {
                """<img src="/images/sub/checkbox_nochecked.gif"> <span>장치$col-$it</span>"""
            }
        }
        val full =
            """
            <table class="detail_category">
              <thead><tr><th>외관</th><th>내장</th><th>안전</th><th>편의</th></tr></thead>
              <tbody><tr>${cols.joinToString("")}</tr></tbody>
            </table>
            """.trimIndent()

        fun parse(table: String) = extractor.extract(
            Jsoup.parse(detailHtml().replace("<div id=\"detail_box\">", "<div id=\"detail_box\">$table")),
        )
        val empty = parse(full)
        assertTrue(empty.options.isEmpty() && empty.sourceOptionsEmpty)
        val checked = parse(full.replaceFirst("nochecked", "checked"))
        assertEquals(listOf("장치0-1"), checked.options)
        assertTrue(!checked.sourceOptionsEmpty)
        for (unknown in listOf(
            "",
            full + full,
            full.replace("외관", "기타"),
            full.replace(cols.first(), ""),
            full.replaceFirst("nochecked", "unknown"),
            full.replaceFirst("장치0-1", ""),
            full.replaceFirst("<br>", "<input checked>"),
            full.replaceFirst("<span>장치0-1</span>", ""),
        )) {
            assertTrue(!parse(unknown).sourceOptionsEmpty)
        }
    }

    private fun detailHtml(): String {
        val keys = listOf(
            "차종",
            "배기량",
            "차량번호",
            "연식",
            "주행거리",
            "색상",
            "변속기",
            "연료",
            "제시번호",
            "사고유무",
            "등록번호",
            "제시일",
            "압류 / 저당",
        )

        val values = listOf(
            "대형",
            "2,970cc",
            "99가1234",
            "2019년 03월",
            "123,456Km",
            "검정",
            "오토",
            "경유",
            "제시123",
            "무사고",
            "등록-77",
            "2025-02-01",
            "있음 / 없음",
        )

        val topRows = keys.zip(values).joinToString(separator = "") { (key, value) ->
            "<li><span class=\"tit\">$key</span><span class=\"txt\">$value</span></li>"
        }

        val filler2To15 = (2..15).joinToString(separator = "") { "<div>f$it</div>" }
        val filler17To20 = (17..20).joinToString(separator = "") { "<div>f$it</div>" }

        return """
            <html>
            <body>
              <div id="detail_box">
                <div class="right">
                  <div>
                    <div class="carContTop">
                      <ul>$topRows</ul>
                    </div>
                  </div>
                </div>
                $filler2To15
                <div>
                  <a><img src="/images/nophoto.jpg"></a>
                  <a><img src="/upload/car1.jpg"></a>
                  <a><img src="https://cdn.example.com/car2.jpg"></a>
                  <a><img src="/upload/car3.jpg"></a>
                  <a><img src="/upload/car4.jpg"></a>
                </div>
                $filler17To20
                <div>
                  <iframe src="https://check.example.com/report/123"></iframe>
                </div>
              </div>
            </body>
            </html>
            """.trimIndent()
    }
}
