package jyk.bcar.geo

import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import kotlin.io.path.exists
import kotlin.io.path.readText
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PriceReviewTest {
    private val site = SiteInput("https://bcarmotors.com/", consultationInbox = true)
    private val example = ListingInput(
        publicId = "case100",
        active = true,
        approvedForPublicDisplay = true,
        manufacturer = "제네시스",
        model = "뉴 GV80 2.5 가솔린 AWD 기본형",
        priceManwon = 700,
        sellingPriceManwon = 740,
        mileageKm = 17_549,
        modelYear = 2025,
        firstRegistration = "2025-05",
        fuel = "휘발유",
        body = "SUV",
        verifiedAt = "2026-12-19T09:58:00Z",
        disclosureCheckedAt = "2026-12-19T09:58:00Z",
        registrationNumber = "00하0000",
        presentationNumber = "제시-1234",
        options = listOf("열선"),
        hasSeizure = false,
        hasMortgage = false,
        seller = mapOf("trade" to "매매알선", "ownerDealer" to "테스트상사"),
        photos = listOf(PhotoInput("a".repeat(64) + ".jpg", "전면", true)),
        sourceListingId = "supplier:123",
        inspectionArchive = InspectionArchiveInput(
            "supplier:123",
            InspectionArchiveFile("inspection.html", "a".repeat(64), "text/html"),
            InspectionArchiveFile("inspection.zip", "b".repeat(64), "application/zip"),
        ),
    )
    private val car = CatalogProjector().project(CatalogInput(site, listOf(example))).listings.single()

    @Test
    fun `recent low price needs multiple signals and ignores margin and seller`() {
        fun held(row: PublicListing) = screenPublicPrices(listOf(row)).isEmpty()
        assertTrue(held(car))
        assertTrue(held(car.copy(registrationNumber = "00가0000", modelYear = 2023, mileageKm = 50_000, priceManwon = 999)))
        assertTrue(held(car.copy(sellingPriceManwon = 1_100, seller = mapOf("trade" to "직접매도"))))
        val other = car.copy(manufacturer = "기아", model = "테스트", registrationNumber = "000 허 0000")
        assertTrue(held(other))
        assertTrue(held(other.copy(registrationNumber = "00호0000", body = "대형차")))
        assertFalse(held(other.copy(registrationNumber = "00가0000")))
        assertFalse(held(other.copy(body = "경차")))
        assertFalse(held(car.copy(modelYear = 2022)))
        assertFalse(held(car.copy(mileageKm = 50_001)))
        assertFalse(held(car.copy(priceManwon = 1_000)))
    }

    @Test
    fun `extreme source prices require five distinct same trim peers and a strict median comparison`() {
        val base = car.copy(modelYear = 2020, priceManwon = 499, mileageKm = 70_000)
        val peers = (1..5).map { base.copy(id = "peer00$it", registrationNumber = "00가000$it", priceManwon = 1000) }

        fun held(extra: PublicListing, subject: PublicListing = base) = subject !in screenPublicPrices(peers.take(4) + extra + subject)

        val last = peers.last()
        assertTrue(held(last.copy(modelYear = 2021, mileageKm = 95_000)))
        assertFalse(held(last, base.copy(priceManwon = 500)))
        assertFalse(held(last.copy(modelYear = 2022)))
        assertFalse(held(last.copy(mileageKm = 95_001)))
        assertFalse(held(last.copy(registrationNumber = "00 가 0001")))
        assertFalse(held(last.copy(registrationNumber = base.registrationNumber)))
        assertFalse(held(last.copy(fuel = "경유")))
        assertFalse(held(last.copy(trim = "다른 등급")))
        assertFalse(held(last.copy(model = "다른 모델")))
        assertFalse(held(last.copy(body = "대형차")))
        val blank = (peers + base).map { it.copy(trim = "") }
        assertEquals(blank, screenPublicPrices(blank))
        val even = (1..6).map { base.copy(id = "even00$it", registrationNumber = "00가000$it", priceManwon = if (it < 4) 900 else 1100) }
        assertEquals(even, screenPublicPrices(even + base))
        assertEquals(7, screenPublicPrices(even + base.copy(priceManwon = 500)).size)
    }

    @Test
    fun `cached details still go through price screening and require verified reports`(@TempDir root: Path) {
        val safe = example.copy(publicId = "case101", priceManwon = 1700, sellingPriceManwon = 1740, registrationNumber = "00가0001")
        val catalog = CatalogProjector().project(CatalogInput(site, listOf(example, safe)))
        val publisher = StaticPublisher(jacksonObjectMapper(), publicR2 = true) { error("Unexpected report read") }
        val output = root.resolve("incremental")
        val cached = setOf("case100", "case101")
        assertFailsWith<IllegalArgumentException> { publisher.write(catalog, output, emptySet(), cached) }
        assertEquals(1, publisher.write(catalog, output, cached, cached))
        assertEquals("""["case101"]""", output.resolve("_geo-listings.json").readText())
        assertFalse(output.resolve("cars/case101/index.html").exists())
        assertFalse("case100" in output.resolve("sitemap.xml").readText())
    }

    @Test
    fun `held offers disappear from every public route and stay in private review`(@TempDir root: Path) {
        val safe = example.copy(publicId = "case101", priceManwon = 1700, sellingPriceManwon = 1740, registrationNumber = "00가0001")
        val catalog = CatalogProjector().project(CatalogInput(site, listOf(example, safe)))
        val json = jacksonObjectMapper()
        for (live in listOf(true, false)) {
            val output = root.resolve(if (live) "public" else "private")
            val publisher = StaticPublisher(json, publicR2 = live, privateR2 = !live) { file ->
                val id = file.removePrefix("preview-").removeSuffix(".html")
                assertTrue(id == "case101" || !live && id == "case100")
                previewDetail(id).byteInputStream()
            }
            val reused = if (live) setOf("case101") else setOf("case100", "case101")
            assertEquals(if (live) 1 else 2, publisher.write(catalog, output, reused))
            assertEquals(!live, output.resolve("cars/case100/index.html").exists())
            assertFalse(output.resolve("reports/case100/index.html").exists())
            val paths = listOf("index.html", "cars/index.html", "cars/themes/weekend-suv/index.html", "_geo-listings.json", "sitemap.xml")
            for (path in paths) {
                val page = output.resolve(path).readText()
                assertEquals(!live, "case100" in page, path)
                assertTrue("case101" in page, path)
            }
        }
    }
}
