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
import kotlin.io.path.readText
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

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
        assertEquals("../../reports/car100/index.html", page.selectFirst("iframe.inspection-viewer")?.attr("data-src"))
        val report = checkNotNull(page.selectFirst("details#inspection-report[open][data-inspection-available]"))
        assertEquals(1, report.select("summary").size)
        assertEquals("전체 접기", report.select("summary .when-open").text())
        assertEquals("전체 펼치기", report.select("summary .when-closed").text())
        assertTrue(report.select("a, button").isEmpty())
        assertEquals("allow-scripts", report.select("iframe").attr("sandbox"))
        assertFalse(report.select("iframe").hasAttr("src"))
        val viewed = Jsoup.parse(output.resolve("reports/car100/index.html").readText())
        val frame = checkNotNull(viewed.selectFirst("iframe"))
        assertEquals("allow-scripts", frame.attr("sandbox"))
        assertContains(frame.attr("srcdoc"), "보관된 점검 결과")
        assertContains(frame.attr("srcdoc"), "Content-Security-Policy")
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
        assertTrue(full.select("iframe.inspection-viewer").isNotEmpty())
        assertTrue(output.resolve("reports/car100/index.html").exists())
        assertFalse(output.resolve("reports/car200/index.html").exists())
        assertTrue(partial.select("#inspection-report").isEmpty())
    }

    @Test
    fun publicGeoShowsFreshAndPinnedZipViewsAndSkipsBrokenReports() {
        val zip = snapshot(original)
        val broken = snapshot(original, "")
        val paired = InspectionArchiveInput(
            sourceListingId,
            originalReference,
            InspectionArchiveFile("inspection.zip", hash(zip), "application/zip"),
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
                        0 -> mapOf("trade" to "매매알선", "ownerDealer" to "소유상사", "agent" to "이전 담당자")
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
        val publisher = StaticPublisher(jacksonObjectMapper(), publicR2 = true) { files.getValue(it).inputStream() }
        assertEquals(2, publisher.write(catalog, output, setOf("car101")))
        for (index in 0..1) {
            val detail = Jsoup.parse(output.resolve("cars/car10$index/index.html").readText())
            assertTrue(detail.select("#inspection-report iframe.inspection-viewer").isNotEmpty())
            assertEquals(index == 0, output.resolve("reports/car10$index/index.html").exists())
            assertContains(detail.select("footer").text(), "test@example.org")
            val seller = detail.select(".seller").text()
            for (shared in listOf("가상 상사", "예시조합", "공통담당자", "A-0001")) assertContains(seller, shared)
            assertFalse("이전 담당자" in seller)
            assertEquals(index == 0, "매매알선" in seller)
            assertEquals(index == 0, "소유상사" in seller)
            assertContains(seller, "소속 상사 가상 상사")
            assertTrue(detail.select("#inspection-report + .seller").isNotEmpty())
            assertTrue(detail.select(".seller details, .seller [hidden], .seller [aria-hidden], .seller button").isEmpty())
            val trade = detail.select(".seller dl:has(dt:containsOwn(매매유형))")
            assertEquals(if (index == 0) "매매유형 매매알선 판매상사 소유상사" else "매매유형 직접매도", trade.text())
            assertFalse("판매상사 가상 상사" in seller)
            assertTrue(detail.select(".seller script").isEmpty())
            assertContains(detail.select(".spec-table").text(), "제시-1234")
            assertContains(detail.select(".spec-table").text(), "12가3456")
            assertContains(detail.select(".spec-table").text(), "저당 없음")
            assertContains(detail.select(".spec-table").text(), "압류 있음")
            assertContains(detail.select(".spec-table").text(), "2026.12.19 01:00")
            assertContains(detail.select(".key-specs").text(), "2022년식")
            assertContains(detail.select(".spec-table").text(), "최초 등록 2021년 1월")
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
        assertEquals("[]", held.resolve("_geo-listings.json").readText())
        val paged = directory.resolve("paged")
        val additional = (1..INVENTORY_PAGE_SIZE).map { catalog.listings.first().copy(id = "extra$it") }
        val expanded = catalog.copy(listings = catalog.listings + additional)
        val pinned = additional.map { it.id }.toSet() + "car101"
        assertEquals(INVENTORY_PAGE_SIZE + 2, publisher.write(expanded, paged, pinned))
        for (path in listOf("cars/catalog.json", "cars/pages/2.json")) {
            val rows = paged.resolve(path).readText()
            assertContains(rows, "extra$INVENTORY_PAGE_SIZE")
            assertContains(rows, "\"year\":2022")
            for (index in 2..5) assertFalse("car10$index" in rows)
        }
        assertFalse(output.resolve("reports/car100/inspection.html").exists())
        assertFalse(output.resolve("reports/car100/inspection.zip").exists())
        assertFailsWith<IllegalArgumentException> {
            publisher.write(catalog, directory.resolve("invalid"), setOf("car102"))
        }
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
