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

    private val archive = InspectionArchiveInput(
        "thebestcar:123",
        InspectionArchiveFile("inspection.html", "a".repeat(64), "text/html"),
        InspectionArchiveFile("inspection.zip", "b".repeat(64), "application/zip"),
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
    fun `publishes a separate home with public listings and a root canonical URL`() {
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
        assertEquals(listOf("car424", "car423", "car422", "car421"), listing.findAll(home).map { it.groupValues[1] }.toList())
        assertEquals(listOf("car424", "car423", "car422", "car421"), listing.findAll(inventory).map { it.groupValues[1] }.toList())
        assertTrue("<loc>https://example.test/catalog/</loc>" in output.resolve("sitemap.xml").readText())
    }

    @Test
    fun `customer host is consistent across the logo links share tags and search metadata`() {
        val origin = "https://chakeycatch.com/"
        val catalog = CatalogProjector().project(CatalogInput(site.copy(baseUrl = origin), listOf(approved.copy(body = "SUV"))))
        val output = directory.resolve("brand")
        StaticPublisher(jacksonObjectMapper()) { byteArrayOf(1).inputStream() }.write(catalog, output)
        for (path in listOf("", "cars/", "cars/car42x/", "cars/themes/weekend-suv/")) {
            val doc = Jsoup.parse(output.resolve(path + "index.html").readText(), origin + path)
            assertTrue("차키캐치" in doc.title())
            assertEquals(doc.title(), doc.select("meta[property=og:title]").attr("content"))
            assertFalse("수원" in doc.title() || "수원" in doc.select("meta[property=og:description]").attr("content"))
            assertEquals(origin + path, doc.select("link[rel=canonical]").attr("href"))
            assertEquals(origin + path, doc.select("meta[property=og:url]").attr("content"))
            assertEquals("차키캐치", doc.select("meta[property=og:site_name]").attr("content"))
            assertEquals(2, doc.select(".brand img[alt=차키캐치]").size)
            for (brand in doc.select(".brand")) {
                assertEquals(origin, brand.absUrl("href"))
                assertEquals(origin + "assets/chakey-catch.svg", brand.select("img").attr("abs:src"))
            }
            assertEquals(origin + "assets/chakey-symbol.svg", doc.select("link[rel=icon]").attr("abs:href"))
        }
        val home = Jsoup.parse(output.resolve("index.html").readText())
        assertEquals("차키캐치 추천 매물", home.select("#pick-heading").text())
        val schema = jacksonObjectMapper().readTree(home.select("script[type=application/ld+json]").first()!!.data())
        assertEquals("차키캐치", schema["name"].asText())
        assertEquals("ChaKey Catch", schema["alternateName"].asText())
        for (file in listOf("catch.svg", "search.svg", "symbol.svg", "ui.woff2", "192.png")) {
            assertTrue(output.resolve("assets/chakey-$file").exists(), file)
        }
        assertTrue("<loc>${origin}cars/car42x/</loc>" in output.resolve("sitemap.xml").readText())
    }

    @Test
    fun `all customer pages ship the illustrated theme and launch the real consultation dialog`() {
        val cars = listOf(
            approved.copy(publicId = "first1", body = "경차", priceManwon = 650),
            approved.copy(publicId = "sport1", body = "SUV"),
            approved.copy(publicId = "family1", model = "카니발"),
            approved.copy(publicId = "truck1", model = "포터", priceManwon = 1200),
        )
        val output = directory.resolve("illustrations")
        val catalog = CatalogProjector().project(CatalogInput(site, cars))
        StaticPublisher(jacksonObjectMapper()) { byteArrayOf(1).inputStream() }.write(catalog, output)
        val styles = output.resolve("styles.css").readText()
        for (image in listOf("drive-dog", "find-mini", "key-mini", "talk-mini", "tape")) {
            val path = "assets/drive/$image.svg"
            assertTrue(path in styles && output.resolve(path).exists(), path)
        }
        val origin = "https://example.test/catalog/"
        for (path in listOf("", "cars/", "cars/first1/") + Theme.entries.map { it.path }) {
            val doc = Jsoup.parse(output.resolve(path + "index.html").readText(), origin + path)
            val button = doc.select("button.consult-float[data-consult]").single()
            assertEquals("구매 상담", button.text())
            assertEquals("consult-dialog", button.attr("aria-controls"))
            assertTrue(doc.select("#consult-dialog #consult-form").isNotEmpty())
            assertEquals(origin + "assets/drive/pop.svg", button.select("img").attr("abs:src"))
            assertTrue(doc.select(".header-contact").isEmpty())
            if (path.startsWith("cars/themes/")) {
                val slug = path.trimEnd('/').substringAfterLast('/')
                assertEquals(origin + "assets/drive/$slug.svg", doc.select(".theme-car").attr("abs:src"))
                assertTrue(output.resolve("assets/drive/$slug.svg").exists())
            }
        }
        assertTrue(output.resolve("assets/drive/pop.svg").exists())
        assertTrue(output.resolve("assets/drive/touch-icon.png").exists())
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
        assertEquals("2023년식 현대 아반떼 · 38,200km | 차키캐치", pages.first().title())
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
    fun `the search target includes the expanded finder and the homepage uses the brand in link previews`() {
        val business = mapOf("name" to "더베스트자동차 <수원>")
        val catalog = CatalogProjector().project(CatalogInput(site.copy(business = business), listOf(approved.copy(modelYear = 2023))))
        val renderer = SiteRenderer(catalog, jacksonObjectMapper(), publicSite = true)
        val home = Jsoup.parse(renderer.home())
        assertEquals("중고차, 더 쉽게.", home.select("#home-title").text())
        assertEquals("./cars/#inventory", home.select("form[role=search]").attr("action"))
        assertEquals("q", home.select("form[role=search] input").attr("name"))
        assertEquals("전체 1대", home.select(".all-stock span").text())
        assertEquals("전체 매물 보기 1대 ›", home.select(".inventory-link").text())
        assertTrue(home.select(".theme-tile").isEmpty())
        assertEquals("차키캐치 중고차", home.title())
        assertEquals(home.title(), home.select("meta[property=og:title]").attr("content"))
        assertEquals(business.getValue("name"), home.select("footer .business-info dd").first()!!.text())
        val schema = jacksonObjectMapper().readTree(home.select("script[type=application/ld+json]").first()!!.data())
        assertEquals("차키캐치", schema["name"].asText())
        assertEquals(home.select("meta[name=description]").attr("content"), schema["description"].asText())
        val inventory = Jsoup.parse(renderer.inventory("../"))
        assertEquals("중고차 매물 | 차키캐치", inventory.title())
        for (doc in listOf(home, inventory)) {
            val description = doc.select("meta[name=description]").attr("content")
            assertEquals(description, doc.select("meta[property=og:description]").attr("content"))
            assertFalse("더베스트자동차" in description || "수원" in description)
        }
        assertTrue(inventory.select("#inventory #search-form #keyword").isNotEmpty())
        assertEquals(1, inventory.select("#search-form #filter-reset").size)
        assertEquals(1, inventory.select("#search-form #make-toggle[aria-controls=make-dialog]").size)
        assertEquals(1, inventory.select("#search-form .chips").size)
        assertTrue(inventory.select("#criteria, .card-arrow").isEmpty())
        assertFalse("차키캐치 중고차" in inventory.body().text())
        assertEquals(listOf("1000", "1500", "2000", "3000"), inventory.select("#budget option").eachAttr("value").drop(1))
        assertEquals(listOf("30000", "50000", "100000", "150000"), inventory.select("#distance option").eachAttr("value").drop(1))
        assertEquals("2023", inventory.select("#year option").last()!!.attr("value"))
        assertEquals("2023", inventory.select(".card").attr("data-year"))
        assertFalse(inventory.select(".consult-picker").hasAttr("hidden"))
        assertEquals("기본순", inventory.select("#sort option").first()!!.text())
        assertTrue(home.select("#compare-bar, #compare-dialog").isEmpty())
        assertTrue(inventory.select("#compare-bar[hidden] #compare-open[disabled]").isNotEmpty())
        val dialog = inventory.getElementById(inventory.select("#compare-open").attr("aria-controls"))!!
        assertEquals("매물 비교", inventory.getElementById(dialog.attr("aria-labelledby"))!!.text())
        assertTrue(inventory.select("#saved-toolbar[hidden] #compare-start[hidden]").isNotEmpty())
        assertTrue(inventory.select("[data-compare]").isEmpty())
        assertEquals(5, dialog.select("#compare-tabs [data-group]").size)
        assertTrue(dialog.select("#compare-products, #compare-groups").all { it.children().isEmpty() })
        assertTrue(inventory.select("script[src*=saved.js][defer]").isNotEmpty())
        assertTrue(inventory.select("link[href*=saved.css]").isNotEmpty())
        assertTrue(home.select("script[src*=saved.js], link[href*=saved.css]").isEmpty())
        assertTrue(dialog.select("button[data-close]").isNotEmpty())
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
    fun `split manufacturer aliases keep the complete title and imported filter group`() {
        val title = "이티밴 EV 밴 프로 2인승"
        val make = "신위안(제이스 모빌리티)"
        val rows = listOf(
            approved.copy(manufacturer = "신위안(제이스", model = "모빌리티) $title"),
            approved.copy(publicId = "car002", manufacturer = make, model = title),
        )
        val catalog = CatalogProjector().project(CatalogInput(site, rows))
        for (car in catalog.listings) {
            assertEquals(make, car.manufacturer)
            assertEquals("imported", vehicleOrigin(car.manufacturer))
            assertEquals("이티밴", car.model)
            assertEquals("EV 밴 프로 2인승", car.trim)
            assertEquals("$make $title", car.fullName)
        }
    }

    @Test
    fun `inventory groups public makes and keeps exact model and trim on small catalogs`() {
        val rows = listOf(
            approved.copy(trim = "1.6 A & B"),
            approved.copy(publicId = "car002", manufacturer = "BMW", model = "X1", trim = "xDrive"),
            approved.copy(publicId = "car003", manufacturer = "미분류"),
            approved.copy(publicId = "car004", manufacturer = "비공개", active = false),
        )
        val catalog = CatalogProjector().project(CatalogInput(site, rows))
        val inventory = Jsoup.parse(SiteRenderer(catalog, jacksonObjectMapper()).inventory("../"))
        val makes = inventory.select("#make [data-origin]").associate { it.attr("value") to it.attr("data-origin") }
        assertEquals(mapOf("현대" to "domestic", "BMW" to "imported", "미분류" to ""), makes)
        assertEquals("domestic", vehicleOrigin("제네시스"))
        assertEquals("domestic", vehicleOrigin("KG모빌리티(쌍용)"))
        assertEquals("imported", vehicleOrigin("테슬라"))
        val card = inventory.select("[data-car=car42x]").single()
        assertEquals("현대", card.attr("data-make"))
        assertEquals("현대 아반떼", card.attr("data-name"))
        assertEquals("1.6 A & B", card.attr("data-trim"))
        assertEquals("trim-dialog", inventory.select("#trim[aria-haspopup=dialog]").single().attr("aria-controls"))
        assertTrue(inventory.select("#trim-dialog #trim-search[type=search]").isNotEmpty())
        assertTrue(inventory.select("#trim-dialog #trim-apply").isNotEmpty())
        assertEquals("맨 위로", inventory.select(".back-to-top[hidden]").attr("aria-label"))
    }

    @Test
    fun `home and finder use separate body and fuel filters from the whole published inventory`() {
        val rows = (1..25).map {
            approved.copy(publicId = "car" + it.toString().padStart(3, '0'), body = "SUV", fuel = "하이브리드")
        } + listOf(
            approved.copy(publicId = "car026", body = "픽업", fuel = "전기"),
            approved.copy(publicId = "car027", body = "RV", fuel = "수소"),
            approved.copy(publicId = "car028", body = "A & B", fuel = "기타"),
            approved.copy(publicId = "hidden1", body = "경차", fuel = "LPG", active = false),
        )
        val renderer = SiteRenderer(CatalogProjector().project(CatalogInput(site, rows)), jacksonObjectMapper())
        val inventory = Jsoup.parse(renderer.inventory("../"))
        assertEquals(listOf("전체", "SUV", "RV", "픽업트럭", "A & B"), inventory.select("#kind-options button").eachText())
        assertEquals(listOf("전체", "전기차", "하이브리드", "수소차", "기타"), inventory.select("#fuel-options button").eachText())
        assertEquals("픽업", inventory.select("#kind-options button:contains(픽업트럭)").attr("data-kind"))
        assertEquals("전기", inventory.select("#fuel-options button:contains(전기차)").attr("data-fuel"))
        assertEquals(2, inventory.select(".filter-options [aria-pressed=true]").size)
        val links = Jsoup.parse(renderer.home()).select(".quick-links a").associate { it.text() to it.attr("href") }
        assertEquals("./cars/?kind=SUV#inventory", links["SUV"])
        assertEquals("./cars/?fuel=전기#inventory", links["전기차"])
        assertEquals("./cars/?fuel=하이브리드#inventory", links["하이브리드"])
        assertFalse("경차" in links || "화물차" in links)
    }

    @Test
    fun `inventory embeds first pages by origin and limits the searchable file to public fields`() {
        val candidates = (1..48).map { approved.copy(publicId = "car" + it.toString().padStart(3, '0'), model = "모델 $it") } +
            approved.copy(publicId = "car049", manufacturer = "BMW", model = "X1", trim = "xDrive") +
            approved.copy(publicId = "hidden1", active = false)
        val numbers = candidates.mapIndexed { index, car -> car.publicId!! to (1000000 + index).toString() }.toMap()
        val catalog = CatalogProjector().project(CatalogInput(site, candidates, listingNumbers = numbers))
        val output = directory.resolve("paged")
        val json = jacksonObjectMapper()
        StaticPublisher(json) { byteArrayOf(1).inputStream() }.write(catalog, output)
        val home = output.resolve("index.html").readText()
        val inventory = output.resolve("cars/index.html").readText()
        val document = Jsoup.parse(inventory)
        assertEquals(24, document.select("#cards [data-car]").size)
        assertEquals(1, document.select("#origin-cards[hidden] [data-car]").size)
        assertTrue(document.select("#origin-cards img[src]").isEmpty())
        assertEquals("1", document.select("#make [value=BMW]").attr("data-count"))
        assertTrue(output.resolve("assets/saved.js").exists())
        assertTrue(output.resolve("assets/saved.css").exists())
        assertTrue(output.resolve("assets/makes/bmw.png").exists())
        assertTrue("data-inventory-size=\"49\"" in inventory && "id=\"pagination\"" in inventory)
        assertFalse("car049" in home || "hidden1" in inventory)
        assertEquals(1, document.select("#origin-cards [data-car=car049]").size)
        assertTrue("loading=\"lazy\"" in inventory && "consult-search" in home)
        val rows = json.readTree(output.resolve("cars/catalog.json").readText())
        assertEquals(49, rows.size())
        assertEquals("1000048", rows[48]["number"].asText())
        assertEquals("BMW", Jsoup.parse(inventory).select("#make [data-origin=imported]").text())
        assertEquals("BMW", rows[48]["make"].asText())
        assertEquals("xDrive", rows[48]["trim"].asText())
        assertFalse("hidden1" in rows.toString())
        val publicFields = setOf("car", "number", "make", "name", "trim", "body", "fuel", "year", "price", "km", "photo")
        assertEquals(publicFields, rows[0].fieldNames().asSequence().toSet())
        assertEquals(24, json.readTree(output.resolve("cars/pages/2.json").readText()).size())
        assertEquals("car049", json.readTree(output.resolve("cars/pages/3.json").readText())[0]["car"].asText())
        assertTrue(output.resolve("cars/car049/index.html").exists())
        assertFalse(output.resolve("cars/pages/4.json").exists())
    }

    @Test
    fun `preserve source grades and keep generation names attached to the model`() {
        val cases = listOf(
            Triple("렉서스", "ES(6세대)", "300h 슈프림"),
            Triple("포드", "머스탱(6세대)", "쿠페 2.3 프리미엄"),
            Triple("기아", "올 뉴모닝(JA)", "가솔린 럭셔리"),
            Triple("기아", "모닝 어반", "프레스티지"),
            Triple("기아", "신형 카니발(KA4)", "9인승 디젤 프레스티지"),
            Triple("기아", "카니발 R", "11인승 디젤 GLX 프리미엄"),
            Triple("기아", "모하비 더 마스터", "3.0 디젤 4WD 마스터즈"),
            Triple("현대", "포터II", "CRDi 슈퍼캡 초장축 스마트"),
            Triple("제네시스", "뉴 GV80", "2.5 가솔린 AWD 기본형"),
            Triple("쉐보레(대우)", "더 넥스트 스파크", "LT 플러스"),
        )
        for ((make, model, trim) in cases) {
            assertEquals(model to trim, modelAndTrim(make, "$model $trim", ""))
        }
        assertEquals("모닝 어반" to "", modelAndTrim("기아", "모닝 어반", ""))
        assertEquals("모닝 어반" to "럭셔리", modelAndTrim("기아", "모닝 어반", " 럭셔리 "))
        assertEquals("카니발2X 리미티드" to "", modelAndTrim("기아", "카니발2X 리미티드", ""))
        assertEquals("포터II 슈퍼캡" to "", modelAndTrim("다른 상표", "포터II 슈퍼캡", ""))
        assertEquals("포터II 기타" to "", modelAndTrim("현대", "포터II 기타", ""))
        assertEquals("모닝 미확인" to "", modelAndTrim("기아", "모닝 미확인", ""))
    }

    @Test
    fun `source titles retain the full configuration in search consultation and structured data`() {
        val raw = approved.copy(
            manufacturer = "기아",
            model = "올 뉴모닝(JA) 가솔린 럭셔리",
            body = "경차",
            priceManwon = 680,
            seller = mapOf("trade" to "매매알선"),
            modelYear = 2021,
        )
        val direct = raw.copy(publicId = "car002", seller = mapOf("trade" to "직접매도"), priceManwon = 690)
        val catalog = CatalogProjector().project(CatalogInput(site, listOf(raw, direct)))
        val first = catalog.listings.first()
        assertEquals("기아 올 뉴모닝(JA)", first.name)
        assertEquals("가솔린 럭셔리", first.trim)
        assertEquals(
            "car002",
            selectThemes(catalog.listings)
                .single()
                .picks
                .first()
                .id,
        )
        val json = jacksonObjectMapper()
        val renderer = SiteRenderer(catalog, json)
        val inventory = Jsoup.parse(renderer.inventory("../"))
        val title = "기아 올 뉴모닝(JA) 가솔린 럭셔리"
        assertTrue(
            inventory
                .select("[data-keywords]")
                .first()!!
                .attr("data-keywords")
                .startsWith(title),
        )
        assertTrue(title in inventory.select("#consult-vehicle").text())
        val detail = Jsoup.parse(renderer.detail(first))
        assertTrue(title in detail.title())
        val links = detail.select(".breadcrumbs a")
        assertEquals(listOf("전체 매물", "기아", "올 뉴모닝(JA)", "가솔린 럭셔리"), links.eachText())
        assertTrue(links[1].attr("href").startsWith("../../cars/?make="))
        assertFalse("model=" in links[1].attr("href") || "trim=" in links[2].attr("href"))
        assertTrue("&model=" in links[3].attr("href") && "&trim=" in links[3].attr("href"))
        assertTrue(detail.select(".back-link").isEmpty())
        val car = json.readTree(detail.select("script[type=application/ld+json]").single().data())
        assertEquals(title, car["name"].asText())
        assertEquals(first.model, car["model"].asText())
        assertEquals(first.trim, car["vehicleConfiguration"].asText())
        val unknown = listOf(raw, direct).map { it.copy(model = "모닝") }
        val empty = CatalogProjector().project(CatalogInput(site, unknown))
        assertEquals(
            direct.publicId,
            selectThemes(empty.listings)
                .single()
                .picks
                .first()
                .id,
        )
    }

    @Test
    fun `direct priority breaks ties before the cutoff and never overrides score or eligibility`() {
        val base = CatalogProjector().project(CatalogInput(site, listOf(approved))).listings.single()
        val best = base.copy(
            id = "car001",
            body = "경차",
            model = "모닝",
            trim = "럭셔리",
            mileageKm = 20000,
            modelYear = 2022,
            priceManwon = 630,
            seller = mapOf("trade" to "매매알선"),
        )
        val direct = best.copy(
            id = "car002",
            seller = mapOf("trade" to "직접매도"),
            priceManwon = 730,
            modelYear = 2021,
            mileageKm = 45000,
        )

        fun first(other: PublicListing) = selectThemes(listOf(best, other)).single().picks.first()
        assertEquals(direct, first(direct))
        val different = direct.copy(model = "레이", trim = "", fuel = "LPG", modelYear = 2019, priceManwon = 750, mileageKm = 50000)
        assertEquals(different, first(different))
        for (other in listOf(
            direct.copy(priceManwon = 751),
            direct.copy(modelYear = 2018),
            direct.copy(mileageKm = 50001),
            direct.copy(photos = emptyList()),
            direct.copy(hasSeizure = true),
            direct.copy(hasMortgage = true),
            direct.copy(seller = emptyMap()),
        )) {
            assertEquals(best, first(other))
        }
        val brokers = List(9) { best.copy(id = "car10$it", registrationNumber = "12가200$it") }
        val lower = direct.copy(priceManwon = 751)
        assertEquals(brokers.take(6), selectThemes(brokers + lower).single().picks)
        val groups = selectThemes(brokers + brokers.first().copy(id = "dup001") + different)
        assertEquals(listOf(different) + brokers.take(5), groups.single().picks)
        val cutoff = brokers.take(5) + brokers.drop(5).map { it.copy(priceManwon = 751) }
        assertEquals(brokers.take(5) + lower, selectThemes(cutoff.reversed() + lower).single().picks)
        val newer = different.copy(id = "car003", modelYear = 2022)
        val cheaper = newer.copy(id = "car004", priceManwon = 720)
        assertEquals(listOf(cheaper, newer, different, best), selectThemes(listOf(best, different, newer, cheaper)).single().picks)
        assertEquals(6, homeRounds(groups + groups).flatten().size)
    }

    @Test
    fun `home starts with eight mixed picks before rotating to the next batch`() {
        val rows = (1..6).flatMap {
            listOf(
                approved.copy(publicId = "suv00$it", body = "SUV", model = "투싼"),
                approved.copy(publicId = "car00$it", body = "경차", model = "캐스퍼", priceManwon = 900),
            )
        }
        val catalog = CatalogProjector().project(CatalogInput(site, rows))
        val home = Jsoup.parse(SiteRenderer(catalog, jacksonObjectMapper()).home())
        val cards = home.select(".pick-grid:not([hidden]) .card")
        assertEquals(8, cards.size)
        assertEquals(listOf("car001", "suv001"), cards.take(2).map { it.attr("data-car") })
        assertEquals(4, home.select(".pick-grid[hidden] img[data-src]").size)
        assertEquals("다른 추천 매물 보기 1 / 2", home.select("button.pick-more").text())
        assertEquals(
            12,
            home
                .select("[data-pick]")
                .eachAttr("data-car")
                .distinct()
                .size,
        )
        assertEquals("12대", home.select(".inventory-link strong").text())
    }

    @Test
    fun `cargo vans and camping conversions stay searchable but are not first car or family picks`() {
        val base = CatalogProjector().project(CatalogInput(site, listOf(approved))).listings.single()
        val compact = base.copy(body = "경차", model = "레이", priceManwon = 770)
        val family = base.copy(id = "family1", body = "RV", model = "카니발", trim = "9인승")
        val van = compact.copy(id = "van001", trim = "밴 스탠다드", priceManwon = 600)
        val camper = family.copy(id = "camp001", trim = "캠핑 카", priceManwon = 1500)
        val groups = selectThemes(listOf(van, compact, camper, family))
        assertEquals(listOf(2, 2), groups.map { it.total })
        assertEquals(listOf(compact, family), groups.flatMap { it.picks })
        assertTrue(selectThemes(listOf(van)).single().picks.isEmpty())
    }

    @Test
    fun `theme eligibility uses the selling price and independent point thresholds`() {
        val base = CatalogProjector().project(CatalogInput(site, listOf(approved.copy(sellingPriceManwon = 2001)))).listings.single()
        assertFalse(Theme.SUV.matches(base.copy(body = "SUV")))
        for (theme in Theme.entries) {
            val car = base.copy(
                model = theme.keyword.ifEmpty { "차량" },
                body = theme.kind.ifEmpty { "기타" },
                sellingPriceManwon = theme.pricePoint.toLong(),
                modelYear = theme.yearPoint,
                mileageKm = theme.kmPoint,
            )
            assertTrue(theme.matches(car))
            assertEquals(3, theme.score(car))
            assertEquals(0, theme.score(car.copy(sellingPriceManwon = car.salePrice + 1, mileageKm = car.mileageKm + 1, modelYear = null)))
            assertTrue(theme.matches(car.copy(sellingPriceManwon = theme.budget.toLong(), mileageKm = theme.maxKm ?: 300000)))
            assertFalse(theme.matches(car.copy(sellingPriceManwon = theme.budget + 1L)))
            theme.maxKm?.let { assertFalse(theme.matches(car.copy(mileageKm = it + 1))) }
        }
    }

    @Test
    fun `only active themes have crawlable pages and real recommendations`() {
        val rows = (0..7).map {
            approved.copy(publicId = "car00$it", modelYear = 2020, model = "투싼", body = "SUV", priceManwon = 1250 + it)
        }
        val catalog = CatalogProjector().project(CatalogInput(site, rows))
        val output = directory.resolve("themed")
        StaticPublisher(jacksonObjectMapper()) { byteArrayOf(1).inputStream() }.write(catalog, output)
        val home = Jsoup.parse(output.resolve("index.html").readText())
        assertEquals("./cars/themes/weekend-suv/", home.select("a[data-theme]").single().attr("href"))
        assertEquals("8대 ›", home.select(".theme-count").text())
        assertEquals(6, home.select(".pick-grid:not([hidden]) .card").size)
        assertEquals("전체 매물 보기 8대 ›", home.select("#picks .inventory-link").text())
        assertEquals("./cars/#inventory", home.select("#picks .inventory-link").attr("href"))
        assertEquals(listOf("themes", "picks"), home.select("#picks, #themes").eachAttr("id"))
        val page = Jsoup.parse(output.resolve("cars/themes/weekend-suv/index.html").readText())
        assertEquals("연출 이미지입니다.", home.select(".art-note").text())
        for (document in listOf(home, page)) {
            val explanation = document.select(".pick-explanation").single()
            assertEquals("가격, 연식, 주행거리를 기준으로 선정합니다.", explanation.select("p").single().text())
            assertTrue(document.select(".pick-explanation details").isEmpty())
            assertFalse("동점" in document.text() || "자사 매물" in document.text())
        }
        val url = "https://example.test/catalog/cars/themes/weekend-suv/"
        assertEquals(url, page.select("link[rel=canonical]").attr("href"))
        assertTrue("CollectionPage" in page.select("script[type=application/ld+json]").single().data())
        assertEquals("../../../cars/car000/", page.select(".card-link").first()!!.attr("href"))
        assertEquals(6, page.select(".pick-reason").size)
        assertEquals(listOf("budget", "km", "year", "sort"), page.select(".theme-selects select").eachAttr("name"))
        assertEquals(8, jacksonObjectMapper().readTree(output.resolve("cars/themes/weekend-suv/catalog.json").readText()).size())
        assertTrue(page.select(".theme-tools[hidden]").isNotEmpty())
        assertEquals("전체 8대 보기 ›", page.select(".theme-filter a").text())
        assertEquals(page.select("[data-all-theme]").attr("href"), page.select(".theme-filter a").attr("href"))
        assertEquals("../../../cars/?kind=SUV&budget=2000&km=100000#inventory", page.select("[data-all-theme]").attr("href"))
        val sitemap = output.resolve("sitemap.xml").readText()
        assertTrue(url in sitemap)
        assertFalse("first-car" in sitemap)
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
        StaticPublisher(json, publicR2 = true) { file ->
            val id = file.removePrefix("preview-").removeSuffix(".html")
            assertTrue(id in reused)
            previewDetail(id).byteInputStream()
        }.write(catalog, target, reused)
        val home = target.resolve("index.html").readText()
        val ids = Regex("""data-car="([^"]+)"""").findAll(home).map { it.groupValues[1] }.toList()
        assertEquals(12, ids.distinct().size)
        assertEquals("car001", ids.first())
        assertFalse("car002" in ids || "최근 확인한 매물" in home)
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
        assertEquals(listOf("차량 기본 정보", "사고·수리 이력", "차량 옵션", "성능·상태점검기록부"), headings.take(4))
        val reportSection = checkNotNull(page.selectFirst("details#inspection-report[open][data-inspection-available]"))
        assertEquals(1, reportSection.select("summary").size)
        assertEquals("#inspection-report", page.select(".price-links a").attr("href"))
        assertEquals(3, page.select(".question-chips button[type=button]").size)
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
    fun `inspection verdicts and part repairs appear independently only for a matching report`() {
        val repairs = listOf(PartRepair("후드", "X"), PartRepair("도어 <좌>", "W"), PartRepair("기타", "U"))
        val candidate = approved.copy(sourceListingId = archive.sourceListingId)
        for (accident in listOf("있음", "없음", null)) {
            for (simple in listOf("있음", "없음", "불명")) {
                val report = archive.copy(history = InspectionHistoryInput(accident, simple, repairs))
                val catalog = CatalogProjector().project(
                    CatalogInput(
                        site,
                        listOf(candidate.copy(inspectionArchive = report), approved.copy(publicId = "car43x", inspectionArchive = report)),
                    ),
                )
                val renderer = SiteRenderer(catalog, jacksonObjectMapper())
                val detail = renderer.detail(catalog.listings.first(), "<p>기록부</p>")
                assertTrue("성능기록부 기준" in detail)
                assertTrue("<dt>사고이력</dt><dd>${accident ?: "미확인"}</dd>" in detail)
                assertTrue("<dt>단순수리</dt><dd>${if (simple == "불명") "미확인" else simple}</dd>" in detail)
                assertTrue("<li>후드 · 교환 (X)</li>" in detail)
                assertTrue("<li>도어 &lt;좌&gt; · 판금 또는 용접 (W)</li>" in detail)
                assertFalse("기타" in Jsoup.parse(detail).select(".part-repairs").text())
                val mismatch = renderer.detail(catalog.listings.last())
                assertTrue("<dt>사고이력</dt><dd>미확인</dd>" in mismatch)
                assertTrue("<dt>단순수리</dt><dd>미확인</dd>" in mismatch)
                assertTrue("<dt>교환·판금·용접</dt><dd>미확인</dd>" in mismatch)
            }
        }
    }

    @Test
    fun `detail displays distinct escaped option names`() {
        val listing = approved.copy(options = listOf(" 내비게이션 ", "", "내비게이션", "A & B <카메라>"))
        val catalog = CatalogProjector().project(CatalogInput(site, listOf(listing, approved.copy(publicId = "car45x"))))
        val renderer = SiteRenderer(catalog, jacksonObjectMapper())
        val detail = renderer.detail(catalog.listings.first())
        assertTrue("<li>내비게이션</li><li>A &amp; B &lt;카메라&gt;</li></ul>" in detail)
        assertTrue("등록된 옵션 정보가 없습니다." in renderer.detail(catalog.listings.last()))
    }

    @Test
    fun `catalog CLI omits source dealership and location fields while keeping the listing and consultation`() {
        val json = jacksonObjectMapper()
        val input = json.valueToTree<ObjectNode>(CatalogInput(site, listOf(approved)))
        val details = mapOf(
            "hasAccident" to "무사고",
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
        assertTrue("<dt>사고이력</dt><dd>미확인</dd>" in detail)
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
        assertTrue("접속 국가" in detail && "매개변수 이름" in detail)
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
            val scripts = listOf("/admin/traffic.js", "/admin.js") + if (mode == "public") listOf("/admin/agent.js") else emptyList()
            assertEquals(scripts, page.select("script[src]").eachAttr("src"))
            assertEquals(mode == "public", page.getElementById("admin-agent") != null)
            assertEquals(mode == "public", output.resolve("admin/agent.js").exists())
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
            for (suffix in listOf("html", "css", "js")) {
                assertEquals(mode == "public", output.resolve("admin/platform-admins.$suffix").exists())
            }
            if (mode == "public") {
                val staff = Jsoup.parse(output.resolve("staff/dashboard.html").readText())
                assertEquals(listOf("/staff/traffic.js", "/staff/admin.js", "/staff/agent.js"), staff.select("script[src]").eachAttr("src"))
                assertEquals("/assets/staff.webmanifest", staff.selectFirst("link[rel=manifest]")?.attr("href"))
                assertTrue(output.resolve("admin/accounts.html").exists())
                assertEquals("담당자 도우미", staff.select("#agent-title").text())
                assertEquals("운영 도우미", page.select("#agent-title").text())
                for (dashboard in listOf(page, staff)) {
                    assertEquals("#/agent", dashboard.select("a#agent-open").attr("href"))
                    assertEquals("#/reports", dashboard.select("#admin-agent a#agent-back").attr("href"))
                    assertEquals(1, dashboard.select("main#admin-agent[hidden] h1#agent-title").size)
                    assertTrue(dashboard.select("dialog#admin-agent, #agent-message[autofocus]").isEmpty())
                    assertEquals("/assets/drive/pop.svg", dashboard.select("#agent-open.consult-float img").attr("src"))
                    assertEquals("/assets/drive/find-mini.svg", dashboard.select("#agent-welcome img").attr("src"))
                    assertEquals(3, dashboard.select("#agent-queries.question-chips button:not([hidden])").size)
                }
                assertFalse(output.resolve("staff/login.html").readText().contains("agent.js"))
            }
            val touchIcon = home.select("link[rel=apple-touch-icon]").attr("href").removePrefix(".")
            val portals = if (mode == "public") listOf("admin", "staff") else listOf("admin")
            for (portal in portals) {
                val manifest = jacksonObjectMapper().readTree(output.resolve("assets/$portal.webmanifest").readText())
                assertEquals(touchIcon, manifest["icons"][0]["src"].asText())
                for (icon in manifest["icons"]) {
                    val path = icon["src"].asText().substringBefore('?').removePrefix("/")
                    val image = javax.imageio.ImageIO.read(output.resolve(path).toFile())
                    assertEquals(icon["sizes"].asText(), "${image.width}x${image.height}")
                    assertEquals(0xffe373, image.getRGB(0, 0) and 0xffffff)
                }
            }
            val screens = if (mode == "public") {
                listOf("staff/login.html", "staff/dashboard.html", "admin/accounts.html", "admin/platform-admins.html")
            } else {
                emptyList()
            }
            for (screen in screens + "admin/index.html") {
                val document = Jsoup.parse(output.resolve(screen).readText())
                assertEquals(touchIcon, document.select("link[rel=apple-touch-icon]").attr("href"))
                assertEquals("/assets/chakey-catch.svg", document.select(".brand img").attr("src").substringBefore('?'))
            }
            assertTrue("icon: '$touchIcon'" in output.resolve("admin/alerts.js").readText())
            for (screen in screens.filter { it == "staff/dashboard.html" } + "admin/index.html") {
                val dashboard = Jsoup.parse(output.resolve(screen).readText())
                val ids = dashboard.select("[id]").eachAttr("id")
                assertEquals(ids.distinct(), ids)
                assertEquals(
                    listOf("1", "3", "5", "7", "30", "custom"),
                    dashboard.select("#period option").eachAttr("value"),
                )
                assertEquals("7", dashboard.select("#period option[selected]").attr("value"))
                assertEquals("유입·봇", dashboard.select("a[href='#/acquisition']").single().text())
                assertEquals(1, dashboard.select("#source-chart").size)
                assertEquals(1, dashboard.select("#panel-acquisition #visit-report #source-chart").size)
                assertEquals(
                    listOf("visit-report", "agent-report"),
                    dashboard.select("#panel-acquisition #traffic-mode button").eachAttr("aria-controls"),
                )
                assertEquals(1, dashboard.select("#panel-acquisition #agent-report[hidden] #agents").size)
            }
            val discovery = checkNotNull(page.selectFirst("#panel-reports #discovery-report[hidden] table"))
            assertEquals(
                listOf("테마", "테마관 노출", "테마관 클릭", "추천 노출", "추천 클릭", "상담 접수"),
                discovery.select("thead th[scope=col]").eachText(),
            )
            assertTrue(page.getElementById(discovery.attr("aria-describedby")) != null)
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
