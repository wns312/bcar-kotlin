package jyk.bcar.geo

import com.fasterxml.jackson.databind.node.ObjectNode
import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import org.jsoup.Jsoup
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.IOException
import java.nio.file.Files
import java.nio.file.Path
import kotlin.io.path.exists
import kotlin.io.path.listDirectoryEntries
import kotlin.io.path.readText
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class StaticPublisherTest {
    @TempDir
    lateinit var directory: Path

    private val site = SiteInput("https://example.test/catalog/")
    private val approved = ListingInput(
        publicId = "car42x",
        active = true,
        approvedForPublicDisplay = true,
        manufacturer = "현대",
        model = "아반떼",
        priceManwon = 1790,
        mileageKm = 38200,
        firstRegistration = "2022-07",
        fuel = "가솔린",
        body = "세단",
        verifiedAt = "2026-12-03T03:00:00Z",
        photos = listOf(PhotoInput("front.webp", "전면 사진", approvedForPublicDisplay = true)),
    )

    @Test
    fun `only projects active approved listings with complete public data and individually approved photos`() {
        val unapprovedPhoto = PhotoInput("private.webp", "확인 전 사진")
        val cases = listOf(
            approved.copy(photos = approved.photos + unapprovedPhoto),
            approved.copy(publicId = "hidden1", active = false),
            approved.copy(publicId = "hidden2", approvedForPublicDisplay = false),
            approved.copy(publicId = "hidden3", priceManwon = null),
            approved.copy(publicId = "hidden4", photos = listOf(unapprovedPhoto)),
            approved.copy(publicId = "hidden5", photos = listOf(PhotoInput("../front.webp", "사진", true))),
            approved.copy(publicId = "../hidden6"),
        )
        val catalog = CatalogProjector().project(CatalogInput(site, cases))
        assertEquals(listOf("car42x"), catalog.listings.map { it.id })
        assertEquals(
            listOf("front.webp"),
            catalog.listings
                .single()
                .photos
                .map { it.file },
        )
        assertEquals(17_900_000L, catalog.listings.single().priceKrw)
        assertFailsWith<IllegalArgumentException> { CatalogProjector().project(CatalogInput(site, listOf(approved, approved))) }
    }

    @Test
    fun `writes escaped static HTML structured catalog data and only approved photo files`() {
        val json = jacksonObjectMapper()
        val catalog = CatalogProjector().project(
            CatalogInput(
                site,
                listOf(
                    approved.copy(model = "A & B </script>", photos = approved.photos + PhotoInput("private.webp", "비공개")),
                    approved.copy(publicId = "hidden1", active = false),
                ),
            ),
        )
        val output = directory.resolve("preview")
        StaticPublisher(json) { file ->
            assertEquals("front.webp", file)
            byteArrayOf(0, 1).inputStream()
        }.write(catalog, output)

        val list = output.resolve("cars/index.html").readText()
        val detail = output.resolve("cars/car42x/index.html").readText()
        val sitemap = output.resolve("sitemap.xml").readText()
        assertTrue("A &amp; B &lt;/script&gt;" in detail && "A &amp; B" in list)
        assertTrue("noindex,nofollow" in detail)
        assertTrue("https://example.test/catalog/cars/car42x/" in sitemap)
        assertFalse("data-photo-step" in detail || "data-photo-index" in detail)
        assertFalse("hidden1" in sitemap || output.resolve("cars/hidden1").exists())
        assertTrue(output.resolve("photos/front.webp").exists())
        assertFalse(output.resolve("photos/private.webp").exists())
        val ldJson = Regex("""<script type="application/ld\+json">(.*?)</script>""").find(detail)!!.groupValues[1]
        assertFalse("</script>" in ldJson)
        val product = json.readTree(ldJson)
        assertEquals("현대 A & B </script>", product["name"].asText())
        assertEquals(17_900_000, product["offers"]["price"].asInt())
        assertEquals("https://example.test/catalog/photos/front.webp", product["image"][0].asText())
    }

    @Test
    fun `vehicle options remain readable in full before the browser measures the rows`() {
        val options = (1..45).map { "차량 옵션 $it" }
        val catalog = CatalogProjector().project(CatalogInput(site, listOf(approved.copy(options = options))))
        val detail = Jsoup.parse(SiteRenderer(catalog, jacksonObjectMapper()).detail(catalog.listings.single()))
        val button = detail.select("button.options-toggle[hidden][aria-expanded=false]").single()
        assertEquals("더보기", button.text())
        val region = requireNotNull(detail.getElementById(button.attr("aria-controls")))
        assertEquals(button, region.nextElementSibling())
        assertEquals(options, region.select(".vehicle-options li:not([hidden])").eachText())
    }

    @Test
    fun `publishes a separate home with public listings separate from the hero and a root canonical URL`() {
        val candidates = (1..4).map { index ->
            approved.copy(publicId = "car42$index", verifiedAt = "2026-12-03T0$index:00:00Z")
        } + approved.copy(publicId = "hidden1", approvedForPublicDisplay = false)
        val catalog = CatalogProjector().project(CatalogInput(site, candidates))
        val output = directory.resolve("preview")
        StaticPublisher(jacksonObjectMapper()) { byteArrayOf(1).inputStream() }.write(catalog, output)

        val home = output.resolve("index.html").readText()
        val inventory = output.resolve("cars/index.html").readText()
        assertTrue("<link rel=\"canonical\" href=\"https://example.test/catalog/\">" in home)
        assertTrue("\"@type\":\"WebSite\"" in home)
        assertTrue("<link rel=\"canonical\" href=\"https://example.test/catalog/cars/\">" in inventory)
        assertTrue("id=\"home-title\"" in home && "href=\"./cars/\"" in home)
        assertFalse("id=\"search-form\"" in home)
        assertTrue("id=\"search-form\"" in inventory)
        val listing = Regex("""data-car="([^"]+)"""")
        assertEquals(listOf("car423", "car422", "car421"), listing.findAll(home).map { it.groupValues[1] }.toList())
        assertEquals(listOf("car424", "car423", "car422", "car421"), listing.findAll(inventory).map { it.groupValues[1] }.toList())
        assertTrue("<loc>https://example.test/catalog/</loc>" in output.resolve("sitemap.xml").readText())
    }

    @Test
    fun `home and inventory display exact counts matching pagination and structured data`() {
        val catalog = CatalogProjector().project(CatalogInput(site, listOf(approved)))
        val json = jacksonObjectMapper()
        val cases = mapOf(0 to "0", 999 to "999", 1_000 to "1,000", 9_999 to "9,999", 10_000 to "10,000", 20_045 to "20,045")
        for ((count, label) in cases) {
            val listings = List(count) { catalog.listings.first().copy(id = "car${it.toString().padStart(5, '0')}") }
            val renderer = SiteRenderer(catalog.copy(listings = listings), json)
            val home = renderer.home()
            val inventory = renderer.inventory("../")
            assertTrue("전체 ${label}대</span>" in home)
            if (count > 12) assertTrue("전체 매물 보기" in home)
            assertTrue("""id="count">${label}대</span>""" in inventory)
            if (count > 24) assertTrue("""data-inventory-size="$count"""" in inventory)
            assertTrue(""""numberOfItems":$count,""" in inventory)
        }
    }

    @Test
    fun `search uses model year rather than registration and never emits a source price in the description`() {
        val one = approved.copy(modelYear = 2023)
        val two = approved.copy(publicId = "car43x", modelYear = 2021, mileageKm = 41000)
        val catalog = CatalogProjector().project(CatalogInput(site, listOf(one, two)))
        val renderer = SiteRenderer(catalog, jacksonObjectMapper())
        val pages = catalog.listings.map { Jsoup.parse(renderer.detail(it)) }
        assertEquals(2, pages.map { it.title() }.distinct().size)
        assertEquals("2023년식 현대 아반떼 · 38,200km | BCAR", pages.first().title())
        val description = pages.first().select("meta[name=description]").attr("content")
        assertTrue("2023년식 현대 아반떼" in description && "38,200km" in description && "2022년 7월" in description)
        assertFalse("1,790" in description || "1790" in description || "점검기록부" in description)
        val missing = Jsoup.parse(renderer.detail(catalog.listings.first().copy(modelYear = null)))
        assertFalse("년식" in missing.title())
        val detail = pages.first()
        assertTrue(detail.select(".consult-picker[hidden] #consult-vehicle option").single().attr("value") == one.publicId)
        assertTrue(detail.select("#consult-selection").isNotEmpty())
        assertFalse("상담할 매물을 고르고" in detail.text())
    }

    @Test
    fun `the search target includes the expanded finder and the dealer is retained in SEO`() {
        val business = mapOf("name" to "더베스트자동차 <수원>")
        val catalog = CatalogProjector().project(CatalogInput(site.copy(business = business), listOf(approved.copy(modelYear = 2023))))
        val renderer = SiteRenderer(catalog, jacksonObjectMapper(), publicSite = true)
        val home = Jsoup.parse(renderer.home())
        assertEquals("가격은 바로 보고 상담은 원할 때만.", home.select("#home-title").text())
        assertEquals(1, home.select("#home-title br").size)
        assertEquals("중고차 매물 보기", home.select(".home-actions a").text())
        assertEquals("./cars/", home.select(".home-actions a").attr("href"))
        assertTrue(home.select(".home-copy p").isEmpty())
        assertEquals("전체 1대", home.select(".home-listings-heading .sample").text())
        assertFalse("수원" in home.select(".home-copy").text())
        assertEquals("BCAR 중고차 매매 | 수원 더베스트자동차 <수원>", home.title())
        val inventory = Jsoup.parse(renderer.inventory("../"))
        assertTrue(inventory.select("#inventory #search-form #keyword").isNotEmpty())
        assertEquals(listOf("1000", "1500", "2000", "3000"), inventory.select("#budget option").eachAttr("value").drop(1))
        assertEquals(listOf("30000", "50000", "100000", "150000"), inventory.select("#distance option").eachAttr("value").drop(1))
        assertEquals("2023", inventory.select("#year option").last()!!.attr("value"))
        assertEquals("2023", inventory.select(".card").attr("data-year"))
        assertFalse(inventory.select(".consult-picker").hasAttr("hidden"))
        assertEquals("기본순", inventory.select("#sort option").first()!!.text())
    }

    @Test
    fun `listing numbers keep original routes and consultation IDs and hide archived listings from public pages`() {
        val projector = CatalogProjector()
        val input = CatalogInput(
            site.copy(baseUrl = "https://example.test/", consultationInbox = true),
            listOf(approved),
            listingNumbers = mapOf("car42x" to "4827316", "hidden1" to "1234567"),
        )
        val output = directory.resolve("numbered")
        StaticPublisher(jacksonObjectMapper()) { byteArrayOf(1).inputStream() }.write(projector.project(input), output)
        val page = output.resolve("cars/car42x/index.html").readText()
        val detail = Jsoup.parse(page)
        assertEquals("482-7316", detail.select(".listing-reference strong").text())
        assertEquals("4827316", detail.select(".copy-number").attr("data-number"))
        assertEquals("car42x", detail.select("#consult-vehicle option").attr("value"))
        assertEquals("4827316", detail.select("#consult-vehicle option").attr("data-number"))
        assertFalse("hidden1" in page || "1234567" in page)
        assertTrue("1234567" in output.resolve("admin/index.html").readText())
        for (bad in listOf(mapOf("hidden1" to "1234567"), input.listingNumbers + ("hidden1" to "4827316"))) {
            assertFailsWith<IllegalArgumentException> { projector.project(input.copy(listingNumbers = bad)) }
        }
    }

    @Test
    fun `inventory embeds only first page and limits the searchable file to public fields`() {
        val candidates = (1..49).map { approved.copy(publicId = "car" + it.toString().padStart(3, '0')) } +
            approved.copy(publicId = "hidden1", active = false)
        val numbers = candidates.mapIndexed { index, car -> car.publicId!! to (1000000 + index).toString() }.toMap()
        val catalog = CatalogProjector().project(CatalogInput(site, candidates, listingNumbers = numbers))
        val output = directory.resolve("paged")
        val json = jacksonObjectMapper()
        StaticPublisher(json) { byteArrayOf(1).inputStream() }.write(catalog, output)
        val home = output.resolve("index.html").readText()
        val inventory = output.resolve("cars/index.html").readText()
        assertEquals(24, Regex("data-car=").findAll(inventory).count())
        assertTrue("data-inventory-size=\"49\"" in inventory && "id=\"pagination\"" in inventory)
        assertFalse("car049" in home || "car049" in inventory)
        assertTrue("loading=\"lazy\"" in inventory && "consult-search" in home)
        val rows = json.readTree(output.resolve("cars/catalog.json").readText())
        assertEquals(49, rows.size())
        assertEquals("1000048", rows[48]["number"].asText())
        assertFalse("hidden1" in rows.toString())
        val publicFields = setOf("car", "number", "name", "trim", "body", "fuel", "year", "price", "km", "photo")
        assertEquals(publicFields, rows[0].fieldNames().asSequence().toSet())
        assertEquals(24, json.readTree(output.resolve("cars/pages/2.json").readText()).size())
        assertEquals("car049", json.readTree(output.resolve("cars/pages/3.json").readText())[0]["car"].asText())
        assertTrue(output.resolve("cars/car049/index.html").exists())
        assertFalse(output.resolve("cars/pages/4.json").exists())
    }

    @Test
    fun `the hero prefers a qualified direct sale and falls back to an attractive brokered car`() {
        val base = CatalogProjector().project(CatalogInput(site, listOf(approved))).listings.single()
        val direct = base.copy(
            seller = mapOf("trade" to "직접매도"),
            photos = List(8) { base.photos.single().copy(file = "photo$it.jpg") },
            accidentStatus = AccidentStatus.NO_ACCIDENT,
            hasMortgage = false,
            hasSeizure = false,
        )
        val brokered = direct.copy(
            id = "car001",
            seller = mapOf("trade" to "매매알선", "ownerDealer" to "다른상사"),
            mileageKm = 10000,
            modelYear = 2025,
        )
        val home = selectPublicHome(listOf(brokered, direct))
        assertEquals(direct, home.featured)
        assertEquals(listOf(brokered), home.cards)
        for (poor in listOf(
            direct.copy(accidentStatus = AccidentStatus.UNKNOWN),
            direct.copy(hasMortgage = true),
            direct.copy(hasSeizure = true),
            direct.copy(photos = direct.photos.take(7)),
            direct.copy(modelYear = 2015),
            direct.copy(mileageKm = 120001),
        )) {
            assertEquals(brokered, selectPublicHome(listOf(poor, brokered)).featured)
        }
        assertEquals(brokered, selectPublicHome(listOf(brokered)).featured)
        val sedan = brokered.copy(id = "car002", body = "중형차", model = "K5")
        val van = brokered.copy(id = "car003", body = "화물차", model = "밴")
        val compact = brokered.copy(id = "car004", body = "경차", model = "모닝")
        val suv = brokered.copy(id = "car005", body = "SUV", model = "쏘렌토")
        val fallback = selectPublicHome(listOf(van, compact, suv, sedan))
        assertEquals(sedan, fallback.featured)
        assertEquals(listOf(compact, suv, van), fallback.cards)
        assertEquals(null, selectPublicHome(listOf(base, direct.copy(photos = emptyList()))).featured)
    }

    @Test
    fun `home interleaves both sources without repeating vehicles and fills from remaining stock`() {
        val base = CatalogProjector().project(CatalogInput(site, listOf(approved))).listings.single()
        val cars = List(24) { index ->
            base.copy(
                id = "car" + index.toString().padStart(3, '0'),
                registrationNumber = "12가" + (1000 + index),
                model = "세단$index",
                seller = if (index < 8) mapOf("trade" to "직접매도") else mapOf("trade" to "매매알선", "ownerDealer" to "다른상사"),
            )
        }
        val home = selectPublicHome(cars + cars.first().copy(id = "dup001"))
        assertEquals(List(12) { if (it % 2 == 0) "직접매도" else "매매알선" }, home.cards.map { it.seller["trade"] })
        assertEquals(13, (listOfNotNull(home.featured) + home.cards).distinctBy { it.registrationNumber }.size)
        val sparse = selectPublicHome(cars.take(3) + cars.drop(8))
        assertEquals(12, sparse.cards.size)
        assertEquals(2, sparse.cards.count { it.seller["trade"] == "직접매도" })
    }

    @Test
    fun `home features twelve different listings without personalized history and cards use prebuilt thumbnails`() {
        val listings = (1..32).map { index ->
            val file = index.toString().padStart(64, '0') + ".jpg"
            approved.copy(
                publicId = "car" + index.toString().padStart(3, '0'),
                modelYear = 2023,
                presentationNumber = "제시-$index",
                registrationNumber = "12가" + (1000 + index),
                disclosureCheckedAt = "2026-12-18T16:00:00Z",
                options = listOf("열선"),
                hasSeizure = false,
                hasMortgage = false,
                sourceListingId = "supplier:$index",
                seller = mapOf("trade" to "매매알선", "ownerDealer" to "테스트상사"),
                inspectionArchive = InspectionArchiveInput(
                    "supplier:$index",
                    InspectionArchiveFile("inspection.html", "a".repeat(64), "text/html"),
                    InspectionArchiveFile("inspection.zip", "b".repeat(64), "application/zip"),
                ),
                model = if (index < 6) "아반떼" else "모델 $index",
                photos = listOf(PhotoInput(file, "사진", approvedForPublicDisplay = true)),
            )
        }
        val target = directory.resolve("public")
        val json = jacksonObjectMapper()
        val catalog = CatalogProjector().project(CatalogInput(site, listings))
        val reused = catalog.listings.map { it.id }.toSet()
        StaticPublisher(json, publicR2 = true) { error("Approved photos and verified reports stay in storage") }
            .write(catalog, target, reused)
        val home = target.resolve("index.html").readText()
        val ids = Regex("""data-car="([^"]+)"""").findAll(home).map { it.groupValues[1] }.toList()
        assertEquals(12, ids.distinct().size)
        assertEquals("car006", ids.first())
        assertFalse("car001" in ids || "최근 확인한 매물" in home)
        assertTrue("매물 둘러보기" in home && "전체 32대</span>" in home)
        assertEquals(9, Regex("data-src=").findAll(home).count())
        assertTrue("<style>" in home && "pretendard.woff2" !in home)
        val first = listings
            .first()
            .photos
            .first()
            .file
        val card = "cards-v1/" + first.substringBefore('.') + ".webp"
        assertTrue("photos/$card" in target.resolve("cars/index.html").readText())
        assertEquals(card, json.readTree(target.resolve("cars/catalog.json").readText())[0]["photo"].asText())
        assertTrue("photos/$first" in target.resolve("cars/car001/index.html").readText())
    }

    @Test
    fun `home explains when the public inventory is empty`() {
        val catalog = CatalogProjector().project(CatalogInput(site, emptyList()))
        val home = SiteRenderer(catalog, jacksonObjectMapper()).home()
        assertTrue("현재 공개된 매물이 없습니다." in home)
        assertTrue("data-consult disabled" in home)
        assertFalse("class=\"home-image\"" in home || "data-car=" in home)
    }

    @Test
    fun `detail gallery preserves the approved photo order and excludes unpublished photos`() {
        val listing = approved.copy(
            photos = approved.photos + listOf(
                PhotoInput("private.webp", "비공개 사진"),
                PhotoInput("rear.webp", "후면 사진", approvedForPublicDisplay = true),
            ),
        )
        val catalog = CatalogProjector().project(CatalogInput(site, listOf(listing)))
        val detail = SiteRenderer(catalog, jacksonObjectMapper()).detail(catalog.listings.single())
        val gallery = detail.substringAfter("id=\"gallery-photo\"").substringBefore("<section class=\"summary\"")
        assertTrue(gallery.indexOf("front.webp") in 0 until gallery.indexOf("rear.webp"))
        assertTrue("data-photo-count aria-live=\"polite\">1 / 2" in gallery)
        assertTrue("data-photo-index=\"0\" aria-pressed=\"true\"" in gallery)
        assertTrue("data-photo-index=\"1\" aria-pressed=\"false\"" in gallery)
        assertFalse("private.webp" in detail)
    }

    @Test
    fun `private preview keeps a listing when every photo has been filtered`() {
        val input = CatalogInput(site, listOf(approved.copy(photos = emptyList())))
        assertTrue(CatalogProjector().project(input).listings.isEmpty())
        val catalog = CatalogProjector(allowMissingPhotos = true).project(input)
        val output = directory.resolve("preview")
        StaticPublisher(jacksonObjectMapper(), privateR2 = true) { error("No photo may be read") }.write(catalog, output)

        val detail = output.resolve("cars/car42x/index.html").readText()
        assertTrue("차량 사진 준비 중" in output.resolve("cars/index.html").readText())
        assertTrue("차량 사진 준비 중" in detail)
        assertTrue("전체화면으로 보기\" disabled" in detail)
        assertTrue("이 차 문의하기" in detail)
        assertFalse("data-photo-step" in detail || "\"image\":" in detail || "front.webp" in detail)
    }

    @Test
    fun `publishes verified inspection pages in their recorded order without an approval flag`() {
        val pages = listOf("report-b.webp", "report-a.png")
        val hash = "4bf5122f344554c53bde2ebb8cd2b7e3d1600ad631c385a5d7cce23c7785459a"
        val origin = InspectionReportProvenance(
            form = "KR_MOLIT_FORM_82",
            sourceListingId = "supplier:test",
            originalSha256 = "a".repeat(64),
        )
        val report = InspectionReportInput(pages, listOf(hash, hash), origin)
        val withReport = approved.copy(sourceListingId = origin.sourceListingId, inspectionReport = report)
        val candidates = listOf(
            withReport,
            approved.copy(publicId = "car43x", inspectionReport = InspectionReportInput(listOf("private.webp"))),
            withReport.copy(publicId = "car44x", inspectionReport = report.copy(pages = pages + "../original.webp")),
            withReport.copy(publicId = "car45x", inspectionReport = report.copy(pages = pages + pages.first())),
            withReport.copy(publicId = "car46x", active = false),
            withReport.copy(publicId = "car47x", sourceListingId = "supplier:another"),
            withReport.copy(publicId = "car48x", inspectionReport = report.copy(provenance = null)),
        )
        val catalog = CatalogProjector().project(CatalogInput(site, candidates))
        val output = directory.resolve("inspection")
        val files = mutableListOf<String>()
        StaticPublisher(jacksonObjectMapper()) { file ->
            files.add(file)
            byteArrayOf(1).inputStream()
        }.write(catalog, output)

        assertEquals(listOf("front.webp") + pages, files)
        val html = output.resolve("cars/car42x/index.html").readText()
        val page = Jsoup.parse(html)
        assertTrue("성능·상태점검기록부" in page.select("meta[name=description]").attr("content"))
        val headings = page.select("main h2").map { it.ownText() }
        assertEquals(listOf("차량 기본 정보", "차량 옵션", "성능·상태점검기록부"), headings.take(3))
        val reportSection = checkNotNull(page.selectFirst("details#inspection-report[open][data-inspection-available]"))
        assertEquals(1, reportSection.select("summary").size)
        assertEquals(pages.size, reportSection.select(".inspection-pages img").size)
        assertTrue(reportSection.select("a, button, details details").isEmpty())
        assertTrue(html.indexOf(pages.first()) in 0 until html.indexOf(pages.last()))
        for (page in pages) {
            assertTrue(output.resolve("reports/car42x/$page").exists())
        }
        assertFalse(origin.originalSha256 in html || origin.sourceListingId in html)
        for (id in listOf("car43x", "car44x", "car45x", "car47x", "car48x")) {
            val incomplete = output.resolve("cars/$id/index.html").readText()
            assertTrue("공식 성능·상태점검기록부가 아직 연결되지 않았습니다." in incomplete)
            assertFalse("data-inspection-available" in incomplete)
            assertFalse(output.resolve("reports/$id").exists())
        }
        val corrupt = directory.resolve("corrupt")
        assertFailsWith<IllegalArgumentException> {
            StaticPublisher(jacksonObjectMapper()) { byteArrayOf(0).inputStream() }.write(catalog, corrupt)
        }
        assertFalse(corrupt.exists())
    }

    @Test
    fun `detail displays confirmed accident status and distinct escaped option names`() {
        val candidates = listOf(
            approved.copy(hasAccident = " 무사고 ", options = listOf(" 내비게이션 ", "", "내비게이션", "A & B <카메라>")),
            approved.copy(publicId = "car43x", hasAccident = "유사고"),
            approved.copy(publicId = "car44x", hasAccident = "단순수리"),
            approved.copy(publicId = "car45x"),
        )
        val catalog = CatalogProjector().project(CatalogInput(site, candidates))
        val renderer = SiteRenderer(catalog, jacksonObjectMapper())
        val pages = catalog.listings.associate { it.id to renderer.detail(it) }
        val detail = pages.getValue("car42x")
        assertTrue("<dt>사고 여부</dt><dd>사고 없음</dd>" in detail)
        assertTrue("<dt>사고 여부</dt><dd>사고 있음</dd>" in pages.getValue("car43x"))
        assertTrue("<dt>사고 여부</dt><dd>미확인</dd>" in pages.getValue("car44x"))
        assertTrue("<dt>사고 여부</dt><dd>미확인</dd>" in pages.getValue("car45x"))
        assertTrue("<li>내비게이션</li><li>A &amp; B &lt;카메라&gt;</li></ul>" in detail)
        assertTrue("등록된 옵션 정보가 없습니다." in pages.getValue("car45x"))
    }

    @Test
    fun `catalog CLI omits source dealership and location fields while keeping the listing and consultation`() {
        val json = jacksonObjectMapper()
        val input = json.valueToTree<ObjectNode>(CatalogInput(site, listOf(approved)))
        val details = mapOf(
            "dealershipName" to "검증용 비공개 상사명",
            "dealershipDescription" to "검증용 비공개 상사 소개",
            "dealershipPhone" to "000-0000-9191",
            "city" to "검증용 소재지",
            "locality" to "검증용 지역",
            "region" to "검증용 소재 지역",
            "serviceArea" to "검증용 상담 지역",
            "carCheckSrc" to "https://source.example/private-report?token=test",
        )
        for (node in listOf(input["site"] as ObjectNode, input["listings"][0] as ObjectNode)) {
            for ((key, value) in details) node.put(key, value)
        }
        val catalogFile = directory.resolve("catalog.json")
        json.writeValue(catalogFile.toFile(), input)
        val photoDir = Files.createDirectory(directory.resolve("input-photos"))
        Files.write(photoDir.resolve("front.webp"), byteArrayOf(1))
        val output = directory.resolve("preview")

        main(arrayOf(catalogFile.toString(), photoDir.toString(), output.toString()))

        val detail = output.resolve("cars/car42x/index.html").readText()
        assertTrue("현대 아반떼" in detail && "이 차 문의하기" in detail)
        assertEquals("중고차 찾기", Jsoup.parse(output.resolve("cars/index.html").readText()).select(".finder-title").text())
        assertFalse("차량 소재지" in detail || "상담 가능 지역" in detail)
        for (file in listOf("index.html", "cars/index.html", "cars/car42x/index.html", "sitemap.xml")) {
            val content = output.resolve(file).readText()
            for ((key, value) in details) {
                assertFalse(key in content || value in content, "$file exposes $key")
            }
            assertFalse("AutoDealer" in content)
        }
    }

    @Test
    fun `all listings use one configured consultation destination and sample remains a preview`() {
        val commonUrl = "https://consult.example/inquiry?source=geo&branch=main#form"
        val candidates = listOf(approved, approved.copy(publicId = "car53z", model = "쏘나타"))
        val input = CatalogInput(site.copy(consultationUrl = commonUrl), candidates)
        val catalog = CatalogProjector().project(input)
        val renderer = SiteRenderer(catalog, jacksonObjectMapper())
        val destinationAttribute = "method=\"post\" action=\"https://consult.example/inquiry?source=geo&amp;branch=main#form\""
        assertTrue(destinationAttribute in renderer.home())
        assertTrue(destinationAttribute in renderer.inventory("../"))
        for (listing in catalog.listings) {
            val detail = renderer.detail(listing)
            assertTrue(destinationAttribute in detail)
            assertTrue("value=\"${listing.id}\" data-name=" in detail)
            assertTrue("매물번호 ${listing.id}</option>" in detail)
            assertTrue("name=\"message\"" in detail && "문의 보내기" in detail)
            assertFalse("name=\"topic\"" in detail)
        }

        val sample = CatalogProjector(sample = true).project(input)
        val sampleDetail = SiteRenderer(sample, jacksonObjectMapper()).detail(sample.listings.first())
        assertFalse("consult.example" in sampleDetail)
        assertTrue("method=\"dialog\"" in sampleDetail && "상담 내용 미리보기" in sampleDetail)
    }

    @Test
    fun `configured consultation destination requires an absolute HTTPS address`() {
        for (url in listOf(
            "consult.example/inquiry",
            "http://consult.example/inquiry",
            "javascript:alert(1)",
            "https://user@consult.example/",
        )) {
            val input = CatalogInput(site.copy(consultationUrl = url), listOf(approved))
            assertFailsWith<IllegalArgumentException> { CatalogProjector().project(input) }
        }
    }

    @Test
    fun `same-origin inbox adds contact and only active public listing identifiers`() {
        val live = SiteInput("https://example.test/", consultationInbox = true, analyticsEnabled = true)
        val listings = listOf(approved, approved.copy(publicId = "hidden1", active = false))
        val output = directory.resolve("inbox")
        val catalog = CatalogProjector().project(CatalogInput(live, listings))
        StaticPublisher(jacksonObjectMapper()) { byteArrayOf(1).inputStream() }.write(catalog, output)

        val detail = output.resolve("cars/car42x/index.html").readText()
        assertTrue("data-inbox=\"/api/consultations\"" in detail && "name=\"contact\"" in detail)
        assertTrue("data-geo-events" in detail && output.resolve("admin/index.html").exists())
        assertEquals("[\"car42x\"]", output.resolve("_geo-listings.json").readText())
        val sample = CatalogProjector(sample = true).project(CatalogInput(live, listings))
        val home = SiteRenderer(sample, jacksonObjectMapper()).home()
        assertFalse("data-inbox" in home || "data-geo-events" in home)
    }

    @Test
    fun `admin assets share the customer styles and start with a single analytics tab`() {
        val live = SiteInput("https://example.test/", consultationInbox = true, analyticsEnabled = true)
        val catalog = CatalogProjector().project(CatalogInput(live, emptyList()))
        for (mode in listOf("public", "review")) {
            val output = directory.resolve(mode)
            StaticPublisher(jacksonObjectMapper(), publicR2 = mode == "public", privateR2 = mode == "review") {
                error("No listing assets expected")
            }.write(catalog, output)
            val page = Jsoup.parse(output.resolve("admin/index.html").readText())
            assertEquals(mode, page.body().attr("data-inventory"))
            assertEquals(listOf("/styles.css", "/admin.css"), page.select("link[rel=stylesheet]").eachAttr("href"))
            assertEquals(listOf("/admin/traffic.js", "/admin.js"), page.select("script[src]").eachAttr("src"))
            val home = Jsoup.parse(output.resolve("index.html").readText())
            val robots = output.resolve("robots.txt").readText()
            assertEquals("noindex,nofollow", page.selectFirst("meta[name=robots]")?.attr("content"))
            if (mode == "public") {
                assertEquals("index,follow", home.selectFirst("meta[name=robots]")?.attr("content"))
                assertTrue("Sitemap: https://example.test/sitemap.xml" in robots)
                val rules = robots.lines()
                val allow = rules.indexOf("Allow: /")
                for (section in listOf("/admin", "/staff", "/api/", "/reports/", "/_geo-")) {
                    assertTrue(rules.indexOf("Disallow: $section") in 1 until allow)
                }
                assertFalse(robots.lines().contains("Disallow: /"))
            } else {
                assertEquals("noindex,nofollow", home.selectFirst("meta[name=robots]")?.attr("content"))
                assertTrue(robots.lines().contains("Disallow: /"))
            }
            assertEquals(mode == "public", output.resolve("staff/login.html").exists())
            if (mode == "public") {
                val staff = Jsoup.parse(output.resolve("staff/dashboard.html").readText())
                assertEquals(listOf("/staff/traffic.js", "/staff/admin.js"), staff.select("script[src]").eachAttr("src"))
                assertEquals("/assets/staff.webmanifest", staff.selectFirst("link[rel=manifest]")?.attr("href"))
                assertTrue(output.resolve("admin/accounts.html").exists())
            }
            val tabs = page.select("[role=tablist] [role=tab]")
            assertEquals("tab-reports", tabs.filter { it.attr("aria-selected") == "true" }.single().id())
            assertEquals("panel-reports", page.select("[role=tabpanel]:not([hidden])").single().id())
            for (tab in tabs) {
                val panel = checkNotNull(page.getElementById(tab.attr("aria-controls")))
                assertEquals(tab.id(), panel.attr("aria-labelledby"))
            }
        }
    }

    @Test
    fun `keeps failed builds out of the destination and preserves an existing output`() {
        val catalog = CatalogProjector().project(CatalogInput(site, listOf(approved)))
        val output = directory.resolve("preview")
        val broken = StaticPublisher(jacksonObjectMapper()) { throw IOException("Missing photo") }
        assertFailsWith<IOException> { broken.write(catalog, output) }
        assertFalse(output.exists())
        assertEquals(emptyList(), directory.listDirectoryEntries())

        val valid = StaticPublisher(jacksonObjectMapper()) { byteArrayOf(1).inputStream() }
        valid.write(catalog, output)
        assertFailsWith<IllegalArgumentException> { broken.write(catalog, output) }
        assertTrue(output.resolve("cars/car42x/index.html").exists())
    }
}
