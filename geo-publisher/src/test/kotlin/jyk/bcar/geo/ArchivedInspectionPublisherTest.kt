package jyk.bcar.geo

import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import org.jsoup.Jsoup
import org.jsoup.nodes.Document
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.ByteArrayOutputStream
import java.nio.file.Path
import java.security.MessageDigest
import java.util.HexFormat
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import kotlin.io.path.exists
import kotlin.io.path.listDirectoryEntries
import kotlin.io.path.readText
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

internal fun previewDetail(id: String) =
    """
    <body data-vehicle="$id"><details id="inspection-report"><div class="inspection-pages">
    <article class="inspection-sheet"><h3>보관된 점검 결과</h3></article>
    </div></details></body>
    """.trimIndent()

class ArchivedInspectionPublisherTest {
    @TempDir
    lateinit var directory: Path

    private val sourceListingId = "thebestcar:123"
    private val original =
        """
        <!doctype html><h1>중고자동차 성능·상태점검기록부</h1>
        <table><tr><th>차량</th><td>테스트 문서</td></tr></table>
        <img src="https://example.test/attachment" onload="external()">
        <script src="https://example.test/script"></script>
        """.trimIndent().encodeToByteArray()
    private val originalReference = InspectionArchiveFile("inspection.html", hash(original), "text/html")

    @Test
    fun staticFormRetainsEveryRowAndOnlyTheIssuedChoicesAcrossFreshAndReusedBuilds() {
        // Synthetic controls in the same order as all 42 rows of the detailed condition table.
        val keys = "11 12 21 221 222 223 23 231 232 233 234 24 311 312 313 321 322 323 324 41 42 43 44 " +
            "51 522 521 524 525 523 61 62 63 71 72 73 74 75 76 91 92 93 81"
        val ids = keys.split(" ")
        val rows = ids.joinToString("") {
            """
            <tr><th>점검 항목 $it</th><td>
              <label><input type="checkbox" id="dc_${it}_1">양호</label>
              <label><input type="checkbox" id="dc_${it}_2">불량</label></td></tr>
            """.trimIndent()
        }
        val states = ids.mapIndexed { i, key -> """"$key":"${i % 3}"""" }.joinToString(",")
        val html =
            """
            <style>.detail {display:none}</style>
            <h1>성능ㆍ상태점검기록부</h1>
            <table class="detail" onclick="external()">
            <tr><th>주행거리</th><td>현재 주행거리 [ <strong>6,382Km</strong> ]</td></tr>
            <tr><th>⑫ 사고이력 (유의사항 4.참조)</th>
            <td><input type="checkbox" checked>없음&nbsp;<input type="checkbox">있음</td>
            <th>단순수리</th><td><label><input type="radio">없음</label><label><input type="radio" checked>있음</label></td></tr>
            <tr><th>리콜대상</th><td><input type="checkbox" id="bc_81_2">해당없음<input type="checkbox" id="bc_81_1">해당</td></tr>
            <tr><th>외판</th><td><label><img id="accout_3">도어</label><label><img id="accout_6">쿼터패널</label></td></tr>
            <tr><th>주요 골격</th><td><label><img id="accbone_12">사이드멤버</label><label><img id="accbone_14">필러패널</label>
            <input type="checkbox" id="accbone_14A_1">A,<input type="checkbox" id="accbone_14B_1">B</td></tr>
            <tr><td colspan="2"><div id="repair_wrap_data"></div></td></tr>
            $rows
            <tr><th>기타정보</th><td><input id="eac_1_1" type="checkbox"><label for="eac_1_1">양호</label>
            <input id="eac_1_2" type="checkbox"><label for="eac_1_2">불량</label></td></tr>
            <tr><th>가격</th><td id="dc_price_1">만원</td><td id="dc_memo_1"></td></tr>
            <tr><th>의견</th><td>판금도색 가능
            ♣ 성능보험료 납부계<span>좌</span> : 예시은행 0000-1234-5678-9 예금주 : 비공개상사 ♣[전기차 점검불가]</td></tr>
            <tr><th>비고</th><td></td></tr></table>
            <p>점검일 2026년 07월 24일</p>
            <img src="https://example.test/secret" onerror="external()">
            <p style="display:none">내부용</p><input type="hidden" value="내부용">
            <script>
            setData('bc', '{"81":"2"}');
            setData('dc', '{$states}');
            setData('dc', '{"1":15}', "price");
            setData('dc', '{"1":"추가 점검 <img onerror=bad>"}', "memo");
            var ucImgOnCheck = '{"51":"X","57":"W"}';
            var ucAccOutCheck = '{"3":"X","6":"W"}';
            var ucAccBoneCheck = '{"12":"T","14B":"1"}';
            var ucEac = '{"1":"2"}';
            external();
            </script>
            """.trimIndent()
        val zip = snapshot(original, html)
        val archive = InspectionArchiveInput(
            sourceListingId,
            originalReference,
            InspectionArchiveFile("inspection.zip", hash(zip), "application/zip"),
        )
        val car = listing("car100", archive).copy(mileageKm = 6157, photos = emptyList())
        val catalog = CatalogProjector(allowMissingPhotos = true, inspectionSnapshotsOnly = true)
            .project(CatalogInput(SiteInput("https://geo.example/"), listOf(car)))
        val files = mapOf("inspection.html" to original, "inspection.zip" to zip)
        val fresh = directory.resolve("fresh")
        StaticPublisher(jacksonObjectMapper(), privateR2 = true) { files.getValue(it).inputStream() }.write(catalog, fresh)
        val detail = fresh.resolve("cars/car100/index.html").readText()
        val page = Jsoup.parse(detail)
        val article = page.select("details#inspection-report[open] article").single()
        assertContains(page.select(".spec-table").text(), "매물 주행거리 6,157km")
        assertFalse("6,157" in article.text())
        val expected = listOf(
            "주행거리 점검 당시 주행거리 6,382km",
            "⑫ 사고이력 없음 (유의사항 4.참조) 단순수리 있음",
            "리콜대상 해당없음",
            "외판 도어 교환 (X) 쿼터패널 판금 또는 용접 (W)",
            "주요 골격 사이드멤버 손상 (T) 필러패널 (표시 미기재) B",
            "수리 도면 표시 도면 위치 51 · 교환 (X) 도면 위치 57 · 판금 또는 용접 (W)",
        ) + ids.mapIndexed { i, key ->
            "점검 항목 $key ${listOf("미선택", "양호", "불량")[i % 3]}"
        } + listOf("기타정보 불량", "가격 15만원 추가 점검 <img onerror=bad>", "의견 판금도색 가능 [전기차 점검불가]", "비고 미기재")
        assertEquals(expected, article.select("tr").eachText())
        assertContains(article.text(), "점검일 2026년 07월 24일")
        assertTrue(article.select("input, label, img, script, iframe, [hidden], [style], [onclick], [id]").isEmpty())
        for (output in listOf(detail, fresh.resolve("reports/car100/index.html").readText())) {
            for (leak in listOf("0000-1234", "비공개상사", "예금주", "계좌", "내부용", "external()", "example.test/secret", "srcdoc")) {
                assertFalse(leak in output, leak)
            }
        }
        val reused = directory.resolve("reused")
        StaticPublisher(jacksonObjectMapper(), privateR2 = true) {
            assertEquals("preview-car100.html", it)
            detail.byteInputStream()
        }.write(catalog, reused, setOf("car100"))
        assertEquals(detail, reused.resolve("cars/car100/index.html").readText())
        assertFalse(reused.resolve("reports/car100/index.html").exists())
        assertFailsWith<IllegalArgumentException> { InspectionBody.fromPreview(detail, "car200") }
        assertFailsWith<IllegalArgumentException> { InspectionBody.fromPreview(detail.replace("inspection-sheet", "old"), "car100") }
    }

    @Test
    fun showsAnArchivedReportForItsListingWithoutABookkeepingApproval() {
        val zip = snapshot(original)
        val descriptor = InspectionArchiveInput(
            sourceListingId,
            originalReference,
            InspectionArchiveFile("inspection.zip", hash(zip), "application/zip"),
        )
        val output = directory.resolve("site")
        val catalog = CatalogProjector().project(
            CatalogInput(
                SiteInput("https://geo.example/"),
                listOf(listing("car100", descriptor), listing("car200", descriptor, "thebestcar:300")),
            ),
        )
        val files = mapOf("front.jpg" to byteArrayOf(1), "inspection.html" to original, "inspection.zip" to zip)
        StaticPublisher(jacksonObjectMapper()) { files.getValue(it).inputStream() }.write(catalog, output)

        val page = Jsoup.parse(output.resolve("cars/car100/index.html").readText())
        assertEquals("../../reports/car100/index.html", page.selectFirst(".inspection-link")?.attr("href"))
        val report = checkNotNull(page.selectFirst("details#inspection-report[open][data-inspection-available]"))
        assertEquals(1, report.select("summary").size)
        assertEquals("전체 접기", report.select("summary .when-open").text())
        assertEquals("전체 펼치기", report.select("summary .when-closed").text())
        assertTrue(report.select("iframe, script, [aria-busy]").isEmpty())
        assertEquals("보관된 점검 결과", report.select("article").text())
        val viewed = Jsoup.parse(output.resolve("reports/car100/index.html").readText())
        assertEquals("보관된 점검 결과", viewed.select("article").text())
        assertTrue(viewed.select("iframe, script").isEmpty())
        assertContains(viewed.html(), "Content-Security-Policy")
        assertFalse(output.resolve("reports/car100/inspection.zip").exists())
        assertFalse(output.resolve("reports/car100/inspection.html").exists())
        assertFalse(output.resolve("reports/car200/index.html").exists())
    }

    @Test
    fun privateGeoShowsTheVehicleWithoutRenderingAnHtmlOnlyReport() {
        val zip = snapshot(original)
        val paired = InspectionArchiveInput(
            sourceListingId,
            originalReference,
            InspectionArchiveFile("inspection.zip", hash(zip), "application/zip"),
        )
        val output = directory.resolve("private")
        val input = CatalogInput(
            SiteInput("https://geo.example/"),
            listOf(
                listing("car100", paired).copy(photos = emptyList()),
                listing("car200", paired.copy(snapshot = null)).copy(photos = emptyList()),
            ),
        )
        val catalog = CatalogProjector(allowMissingPhotos = true, inspectionSnapshotsOnly = true).project(input)
        val files = mapOf("inspection.html" to original, "inspection.zip" to zip)
        StaticPublisher(jacksonObjectMapper(), privateR2 = true) { files.getValue(it).inputStream() }.write(catalog, output)

        val full = Jsoup.parse(output.resolve("cars/car100/index.html").readText())
        val partial = Jsoup.parse(output.resolve("cars/car200/index.html").readText())
        assertEquals("보관된 점검 결과", full.select("#inspection-report article").text())
        assertTrue(output.resolve("reports/car100/index.html").exists())
        assertFalse(output.resolve("reports/car200/index.html").exists())
        assertTrue(partial.select("#inspection-report").isEmpty())
    }

    @Test
    fun publicGeoShowsFreshAndPinnedZipViewsAndSkipsBrokenReports() {
        val signature =
            """
            <table><tr><th>서명</th></tr><tr><td>2026년 10월 07일<br>점검자 김점검 (인)<br>
            중고자동차 성능ㆍ상태 고지자 소유상사 &lt;본점&gt; &amp; 지점 박고지 (인)</td></tr></table>
            """.trimIndent()
        val zip = snapshot(original, "<h1>보관된 점검 결과</h1>$signature")
        val broken = snapshot(original, "")
        val paired = InspectionArchiveInput(
            sourceListingId,
            originalReference,
            InspectionArchiveFile("inspection.zip", hash(zip), "application/zip"),
            history = InspectionHistoryInput("없음", "있음", listOf(PartRepair("후드", "X"))),
        )
        val invalid = paired.copy(snapshot = InspectionArchiveFile("bad.zip", hash(broken), "application/zip"))
        val input = CatalogInput(
            SiteInput(
                "https://bcarmotors.com/",
                consultationInbox = true,
                business = mapOf(
                    "name" to "가상 상사",
                    "email" to "test@example.org",
                    "association" to "예시조합",
                    "agent" to "<script>공통담당자</script>",
                    "card" to "A-0001",
                ),
            ),
            listOf(paired, paired, paired.copy(snapshot = null), invalid, paired, paired).mapIndexed { index, archive ->
                listing("car10$index", archive).copy(
                    modelYear = 2022,
                    disclosureCheckedAt = "2026-12-18T16:00:00Z",
                    options = listOf("열선", "내비게이션"),
                    presentationNumber = "제시-1234",
                    registrationNumber = "12가3456",
                    hasSeizure = true,
                    hasMortgage = false,
                    seller = when (index) {
                        0 -> mapOf("trade" to "매매알선", "ownerDealer" to "소유상사 <본점> & 지점", "agent" to "이전 담당자")
                        3 -> mapOf("trade" to "매매알선", "ownerDealer" to "보류상사")
                        4 -> emptyMap()
                        5 -> mapOf("trade" to "매매알선", "ownerDealer" to " ")
                        else -> mapOf("trade" to "직접매도")
                    },
                    photos = listOf(PhotoInput("a".repeat(64) + ".jpg", "앞 사진", approvedForPublicDisplay = true)),
                )
            },
        )
        val catalog = CatalogProjector(inspectionSnapshotsOnly = true).project(input)
        val output = directory.resolve("public")
        val files = mapOf("inspection.html" to original, "inspection.zip" to zip, "bad.zip" to broken)
        val publisher = StaticPublisher(jacksonObjectMapper(), publicR2 = true) { file ->
            if (file.startsWith("preview-")) {
                previewDetail(file.removePrefix("preview-").removeSuffix(".html"))
                    .replace("</article>", "$signature</article>")
                    .byteInputStream()
            } else {
                files.getValue(file).inputStream()
            }
        }
        assertEquals(2, publisher.write(catalog, output, setOf("car101")))
        assertEquals(3, output.resolve("cars/disclosures").listDirectoryEntries().size)
        assertContains(output.resolve("robots.txt").readText(), "Disallow: /cars/disclosures/")
        assertFalse("disclosures/" in output.resolve("sitemap.xml").readText())
        for (index in 0..1) {
            val html = output.resolve("cars/car10$index/index.html").readText()
            assertTrue(listOf("매매유형", "직접매도", "매매알선", "소유상사", "판매상사").none { it in html })
            val detail = Jsoup.parse(html)
            assertEquals("보관된 점검 결과", detail.select("#inspection-report article h3").text())
            assertContains(detail.select("#inspection-report td").text(), "2026년 10월 07일 점검자 김점검 (인)")
            assertFalse("박고지" in html || "고지자 소유상사" in html)
            val notifier = detail.select("#inspection-report td [data-nosnippet] iframe.notifier-info").single()
            val notice = Jsoup.parse(output.resolve("cars/car10$index").resolve(notifier.attr("src")).readText())
            assertEquals("중고자동차 성능ㆍ상태 고지자 소유상사 <본점> & 지점 박고지 (인)", notice.body().text())
            assertEquals("noindex,nofollow,nosnippet", notice.select("meta[name=robots]").attr("content"))
            assertEquals(index == 0, output.resolve("reports/car10$index/index.html").exists())
            assertContains(detail.select("footer").text(), "test@example.org")
            val seller = detail.select(".seller").text()
            for (shared in listOf("가상 상사", "예시조합", "공통담당자", "A-0001")) assertContains(seller, shared)
            assertFalse("이전 담당자" in seller)
            assertContains(seller, "소속 상사 가상 상사")
            assertTrue(detail.select("#inspection-report + .seller").isNotEmpty())
            assertTrue(detail.select(".seller details, .seller [hidden], .seller [aria-hidden], .seller button").isEmpty())
            val frame = detail.select(".seller [data-nosnippet] iframe").single()
            assertEquals("allow-same-origin", frame.attr("sandbox"))
            assertEquals("매매 정보", frame.attr("title"))
            val document = output.resolve("cars/car10$index").resolve(frame.attr("src")).readText()
            val key = hash("text/html; charset=utf-8\u0000$document".encodeToByteArray())
            assertEquals("../../cars/disclosures/$key.html", frame.attr("src"))
            val sale = Jsoup.parse(document)
            assertEquals("noindex,nofollow,nosnippet", sale.select("meta[name=robots]").attr("content"))
            val expected = if (index == 0) "매매유형 매매알선 판매상사 소유상사 <본점> & 지점" else "매매유형 직접매도"
            assertEquals(expected, sale.select(".disclosure dl").text())
            assertTrue(sale.select("script, iframe, [hidden]").isEmpty())
            assertTrue(detail.select(".seller script").isEmpty())
            assertContains(detail.select(".spec-table").text(), "제시-1234")
            assertContains(detail.select(".spec-table").text(), "12가3456")
            assertContains(detail.select(".spec-table").text(), "저당 없음")
            assertContains(detail.select(".spec-table").text(), "압류 있음")
            assertContains(detail.select(".spec-table").text(), "2026.12.19 01:00")
            assertContains(detail.select(".key-specs").text(), "2022년식")
            assertContains(detail.select(".spec-table").text(), "최초 등록 2021년 1월")
            assertContains(detail.select("#history-title").text(), "성능기록부 기준")
            assertContains(detail.select(".spec-table").text(), "사고이력 없음 단순수리 있음")
            assertContains(detail.select(".part-repairs").text(), "후드 · 교환 (X)")
            assertContains(detail.select(".vehicle-options").text(), "열선 내비게이션")
            assertContains(detail.html(), "vehicleModelDate")
            assertContains(detail.html(), "dateVehicleFirstRegistered")
        }
        for (index in 2..5) {
            assertFalse(output.resolve("cars/car10$index/index.html").exists())
            assertFalse(output.resolve("reports/car10$index/index.html").exists())
            for (file in listOf("index.html", "cars/index.html", "sitemap.xml", "_geo-listings.json")) {
                assertFalse("car10$index" in output.resolve(file).readText())
            }
        }
        assertContains(output.resolve("_geo-listings.json").readText(), "car101")
        val valid = catalog.listings.first()
        val missing = listOf(
            valid.copy(id = "noregno", registrationNumber = null),
            valid.copy(id = "nopres", presentationNumber = " "),
            valid.copy(id = "noflags", hasMortgage = null),
            valid.copy(id = "noyear", modelYear = null),
            valid.copy(id = "noopts", options = emptyList()),
            valid.copy(id = "legacy", disclosureCheckedAt = null),
        )
        val held = directory.resolve("held")
        assertEquals(0, publisher.write(catalog.copy(listings = missing), held))
        assertFalse(held.resolve("cars/disclosures").exists())
        assertEquals("[]", held.resolve("_geo-listings.json").readText())
        val paged = directory.resolve("paged")
        val additional = (1..INVENTORY_PAGE_SIZE).map { catalog.listings.first().copy(id = "extra$it") }
        val expanded = catalog.copy(listings = catalog.listings + additional)
        val pinned = additional.map { it.id }.toSet() + "car101"
        assertEquals(INVENTORY_PAGE_SIZE + 2, publisher.write(expanded, paged, pinned))
        assertEquals(3, paged.resolve("cars/disclosures").listDirectoryEntries().size)
        for (path in listOf("cars/catalog.json", "cars/pages/2.json")) {
            val rows = paged.resolve(path).readText()
            assertContains(rows, "extra$INVENTORY_PAGE_SIZE")
            assertContains(rows, "\"year\":2022")
            assertFalse("직접매도" in rows || "매매알선" in rows || "소유상사" in rows)
            for (index in 2..5) assertFalse("car10$index" in rows)
        }
        assertFalse(output.resolve("reports/car100/inspection.html").exists())
        assertFalse(output.resolve("reports/car100/inspection.zip").exists())
        assertFailsWith<IllegalArgumentException> {
            publisher.write(catalog, directory.resolve("invalid"), setOf("car102"))
        }
    }

    @Test
    fun localFormatsKeepTheirFallbacksWithoutExpandingR2Eligibility() {
        val assets = mutableMapOf("front.jpg" to byteArrayOf(1), originalReference.file to original)
        val listings = listOf("application/pdf" to "pdf", "image/jpeg" to "jpg", "image/png" to "png").map { (type, ext) ->
            val name = "document.$ext"
            val bytes = type.encodeToByteArray()
            assets[name] = bytes
            listing("car$ext", InspectionArchiveInput(sourceListingId, InspectionArchiveFile(name, hash(bytes), type)))
        } + listing("carhtml", InspectionArchiveInput(sourceListingId, originalReference))
        val input = CatalogInput(SiteInput("https://geo.example/"), listings)
        val local = directory.resolve("local")
        StaticPublisher(jacksonObjectMapper()) { assets.getValue(it).inputStream() }.write(CatalogProjector().project(input), local)
        for (ext in listOf("pdf", "jpg", "png", "html")) {
            val report = Jsoup.parse(local.resolve("cars/car$ext/index.html").readText()).select("#inspection-report")
            when (ext) {
                "pdf" -> assertEquals("../../reports/carpdf/original.pdf", report.select("a").attr("href"))
                "html" -> assertContains(report.select("article").text(), "테스트 문서")
                else -> assertEquals("../../reports/car$ext/original.$ext", report.select("img").attr("src"))
            }
        }
        val restricted = CatalogProjector(inspectionSnapshotsOnly = true).project(input)
        assertEquals(4, restricted.listings.size)
        assertTrue(restricted.listings.all { it.inspectionArchive == null })
    }

    @Test
    fun invalidLiteralDoesNotRunCodeOrAssumeNormalAndCachedMarkupIsCleanedAgain() {
        val source = Jsoup.parse(
            """
            <table><tr><th>오일</th><td>
            <label><input id="dc_1_1" type="checkbox">정상</label><label><input id="dc_1_2" type="checkbox">누유</label>
            </td></tr></table>
            <p>색상 <select><option>검정</option><option selected>청색</option></select></p>
            <p>메모 <textarea>확인 필요</textarea></p>
            <script>setData('dc', 'broken'); alert(0);</script>
            """.trimIndent(),
        )
        val report = Jsoup.parseBodyFragment(InspectionBody.fromArchive(source, null))
        assertEquals("오일 미선택", report.select("tr").text())
        assertContains(report.text(), "판독할 수 없습니다")
        assertContains(report.text(), "색상 청색")
        assertContains(report.text(), "메모 확인 필요")
        assertFalse("alert" in report.html())
        val html = previewDetail("car123").replace(
            "</article>",
            """<style>body{display:none}</style><script>bad()</script><div class="summary" onclick="bad()">계좌 000-123-456789</div></article>""",
        )
        val cleaned = InspectionBody.fromPreview(html, "car123")
        assertFalse("bad" in cleaned || "summary" in cleaned || "123" in cleaned || "display" in cleaned)
    }

    @Test
    fun rendersOriginalTextWhenOnlyTheOriginalWasCaptured() {
        val output = directory.resolve("original/index.html")
        val publisher = ArchivedInspectionPublisher { original.inputStream() }
        publisher.write(InspectionArchiveInput(sourceListingId, originalReference), output)
        val page = output.readText()
        assertContains(page, "테스트 문서")
        assertContains(page, "일부 사진과 점검 표시는")
        assertFalse("https://example.test" in page)
        assertFalse("<script" in page)
        assertFalse("onload" in page)
    }

    @Test
    fun rejectsACorruptOriginalOrASnapshotForAnotherOriginal() {
        val zip = snapshot(byteArrayOf(1))
        val descriptor = InspectionArchiveInput(
            sourceListingId,
            originalReference,
            InspectionArchiveFile("inspection.zip", hash(zip), "application/zip"),
        )
        val publisher = ArchivedInspectionPublisher { if (it.endsWith(".zip")) zip.inputStream() else original.inputStream() }
        assertFailsWith<IllegalArgumentException> { publisher.write(descriptor, directory.resolve("mismatch.html")) }
        val corrupt = ArchivedInspectionPublisher { byteArrayOf(2).inputStream() }
        assertFailsWith<IllegalArgumentException> {
            corrupt.write(descriptor.copy(snapshot = null), directory.resolve("corrupt.html"))
        }
    }

    private fun listing(id: String, report: InspectionArchiveInput, sourceId: String = sourceListingId) =
        ListingInput(
            publicId = id,
            active = true,
            approvedForPublicDisplay = true,
            manufacturer = "현대",
            model = "아반떼",
            fuel = "가솔린",
            body = "세단",
            priceManwon = 1000,
            mileageKm = 20000,
            firstRegistration = "2021-01",
            verifiedAt = "2026-12-07T01:00:00Z",
            photos = listOf(PhotoInput("front.jpg", "앞 사진", approvedForPublicDisplay = true)),
            sourceListingId = sourceId,
            inspectionArchive = report,
        )

    private fun snapshot(source: ByteArray, html: String = "<h1>보관된 점검 결과</h1>"): ByteArray {
        val view = Document.createShell("")
        view
            .body()
            .appendElement("iframe")
            .attr("sandbox", "allow-scripts")
            .attr("srcdoc", html)
        val buffer = ByteArrayOutputStream()
        ZipOutputStream(buffer).use { zip ->
            for ((name, data) in listOf("original.html" to source, "view.html" to view.outerHtml().encodeToByteArray())) {
                zip.putNextEntry(ZipEntry(name))
                zip.write(data)
                zip.closeEntry()
            }
        }
        return buffer.toByteArray()
    }

    private fun hash(bytes: ByteArray) = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))
}
