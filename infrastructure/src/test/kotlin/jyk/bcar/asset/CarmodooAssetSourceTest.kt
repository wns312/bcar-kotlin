package jyk.bcar.asset

import jyk.bcar.automation.job.act.sources.detail.DetailExtractor
import jyk.bcar.domain.Car
import jyk.bcar.port.DetailCarSource
import jyk.bcar.port.DetailFallbackPaused
import jyk.bcar.port.DetailSourceUnavailable
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import java.net.URI
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CarmodooAssetSourceTest {
    private val photo = "https://image.carmodoo.com/cars/front.jpg"
    private val rear = "https://image.carmodoo.com/cars/rear.jpg"
    private val report = "https://ck.carmodoo.com/carCheck/carmodooPrint.do?checkNum=fixture"
    private val detail =
        """
        <div id="detail_box">
          <div class="carContTop"><ul><li><span class="tit">차량번호</span><span class="txt">12가1234</span></li></ul></div>
          <img name="small_img_0" src="${photo}__THUM">
          <img name="small_img_1" src="$rear">
          <img name="small_img_2" src="https://other.invalid/vehicle.jpg">
          <img name="small_img_3" src="/nophoto.jpg">
          <img name="small_img_4" src="">
        </div>
        <iframe src="$report"></iframe>
        """.trimIndent()

    @Test
    fun readsOnlyPublicSameSiteListingsAndPreservesPhotoOrder() = runTest {
        val site = CarmodooAssetSite.GYEONGGICAR
        val paths = mapOf(
            "/car/carList.html?cho=1&page=2" to """var p_url = "_inc_carList.html"; var p_data = "page=2&amp;cho=1";""",
            "/car/_inc_carList.html?page=2&cho=1" to
                """
                <a href="https://other.invalid/car/carView.html?m_no=22">other site</a>
                <a href="carView.html?m_no=33">local listing</a>
                <a href="carView.html?m_no=44">sold</a>
                """.trimIndent(),
            "/car/carView.html?m_no=33" to detail,
            "/car/carView.html?m_no=44" to detail.replace("12가1234", "12가1234 판매완료"),
        )
        val source = CarmodooAssetSource(site) { url ->
            val body = paths.getValue(url.toString().removePrefix(site.origin.toString()))
            DownloadedAsset(url, body.encodeToByteArray(), "text/html;charset=UTF-8")
        }
        val car = source.readPage(page = 2, limit = 3).single()
        assertEquals("carmodoo:gyeonggicar:33", car.listingId)
        assertEquals(listOf(photo, rear), car.imageUrls)
        assertEquals(report, car.inspectionReportUrl)
    }

    @Test
    fun readsSuwoncarHomeFeed() = runTest {
        val site = CarmodooAssetSite.SUWONCAR
        val source = CarmodooAssetSource(site) { url ->
            val body = when (url.path) {
                "/common/ajax/mainCarList.html" -> """{"onbox1":"<a href='/car/carView.html?m_no=33'>listing</a>"}"""
                "/car/carView.html" -> detail
                else -> error("Unexpected source path")
            }
            DownloadedAsset(url, body.encodeToByteArray(), null)
        }
        assertEquals("carmodoo:suwoncar:33", source.readPage(1, 1).single().listingId)
    }

    @Test
    fun matchesOnPlateAndSharedProviderEvidenceDespiteDifferentListingIds() {
        val site = CarmodooAssetSite.GYEONGGICAR
        val primary = AssetVehicle("12가1234", "1", listOf(photo.replace("https:", "http:"), rear), report)
        val mirror = AssetVehicle("12가1234", "2", listOf(rear, photo), sourceKey = site.sourceKey)
        assertTrue(matchesCarmodooActiveVehicle(primary, mirror, site))
        assertTrue(matchesCarmodooActiveVehicle(primary, mirror.copy(imageUrls = emptyList(), inspectionReportUrl = report), site))
        assertFalse(matchesCarmodooActiveVehicle(primary, mirror.copy(carNumber = "34나5678"), site))
        assertFalse(matchesCarmodooActiveVehicle(primary, mirror.copy(imageUrls = listOf(photo, photo)), site))
        assertFalse(matchesCarmodooActiveVehicle(primary, mirror.copy(imageUrls = listOf("${photo}__THUM", rear)), site))
        assertEquals(URI(photo), carmodooPhotoUrl(site.origin, photo, site.imageHosts))
    }

    @Test
    fun eachOfTheSevenShardsHasItsOwnSource() {
        assertEquals(
            listOf("no1-kcar", "jym", "pocari", "insaeng", "gojunyong", "eutteum", "hangisa"),
            (0 until 7).map { CarmodooDetailCarSource.siteForShard(it, 7)?.slug },
        )
        assertNull(CarmodooDetailCarSource.siteForShard(7, 7))
        assertNull(CarmodooDetailCarSource.siteForShard(0, 8))
        assertNull(CarmodooDetailCarSource.siteForShard(0, 1))
    }

    @Test
    fun matchingDetailUsesTheAssignedSiteAndRetainsSharedAssets() = runTest {
        val requested = mutableListOf<URI>()
        val site = CarmodooAssetSite.GYEONGGICAR
        val archive = CarmodooAssetSource(site) { url ->
            requested += url
            DownloadedAsset(url, matchingDetail().encodeToByteArray(), "text/html; charset=UTF-8")
        }
        val extractor = DetailExtractor()
        val source = CarmodooDetailCarSource({ archive.collectDetail(it, extractor) }, DetailCarSource { error("Unexpected fallback") })

        val collected = source.collect(draft())

        assertEquals(listOf(site.origin.resolve("/car/carView.html?m_no=33")), requested)
        assertEquals(site.sourceKey, collected.sourceKey)
        assertEquals("2019-03", collected.modelYear)
        assertEquals(listOf(photo, rear), collected.images)
        assertEquals(report, collected.carCheckSrc)
        assertEquals("매매알선", collected.tradeType)
        assertEquals("예시모터스", collected.sellingDealer)
    }

    @Test
    fun wrongVehicleFallsBackButRateLimitingStopsTheShard() = runTest {
        val site = CarmodooAssetSite.GYEONGGICAR
        val extractor = DetailExtractor()
        val vehicle = draft()
        val archive = CarmodooAssetSource(site) { url ->
            DownloadedAsset(url, matchingDetail().replace("12가1234", "34나5678").encodeToByteArray(), null)
        }
        var fallbackCalls = 0
        val primary = DetailCarSource {
            assertEquals(vehicle, it)
            fallbackCalls++
            extractor.extract(org.jsoup.Jsoup.parse(matchingDetail()))
        }
        val source = CarmodooDetailCarSource({ archive.collectDetail(it, extractor) }, primary)
        assertNull(source.collect(vehicle).sourceKey)
        assertEquals(1, fallbackCalls)

        val rateLimited = CarmodooAssetSource(site) { throw AssetSourceHttpException(429, "60") }
        val throttledSource = CarmodooDetailCarSource({ rateLimited.collectDetail(it, extractor) }, primary)
        assertFailsWith<DetailSourceUnavailable> { throttledSource.collect(vehicle) }
        assertEquals(1, fallbackCalls)
    }

    @Test
    fun pausedFallbackIsNotContactedAgainAndOtherListingsStillUseTheirOwnSource() = runTest {
        for (status in listOf(403, 429)) {
            var calls = 0
            val found = DetailExtractor().extract(org.jsoup.Jsoup.parse(matchingDetail()))
            val source = CarmodooDetailCarSource(
                { car -> found.takeIf { car.detailPageNum == "44" } },
                DetailCarSource {
                    calls++
                    throw DetailSourceUnavailable("thebestcar", AssetSourceHttpException(status, null))
                },
            )
            repeat(2) { assertEquals(status, assertFailsWith<DetailFallbackPaused> { source.collect(draft()) }.status) }
            assertEquals(found, source.collect(draft().copy(detailPageNum = "44")))
            assertEquals(1, calls)
        }
    }

    private fun draft(): Car = Car("12가1234", "표본", "", "33", "", "", "", 2500)

    private fun matchingDetail(): String {
        val fields = mapOf(
            "차종" to "대형",
            "배기량" to "2,970cc",
            "차량번호" to "12가1234",
            "연식" to "2019년 03월",
            "주행거리" to "30,000km",
            "색상" to "검정",
            "변속기" to "오토",
            "연료" to "경유",
            "제시번호" to "제시123",
            "사고유무" to "무사고",
            "등록번호" to "등록-77",
            "제시일" to "2025-02-01",
            "압류 / 저당" to "있음 / 없음",
            "판매방식/동의여부" to """매매알선<button><div class="help_cont">판매상사 : 예시모터스<br>광고동의여부 : 동의</div></button>""",
        )
        val rows = fields.entries.joinToString("") { (key, value) ->
            """<li><span class="tit">$key</span><span class="txt">$value</span></li>"""
        }
        return detail.replace(
            """<div class="carContTop"><ul><li><span class="tit">차량번호</span><span class="txt">12가1234</span></li></ul></div>""",
            """<div class="right"><div><div class="carContTop"><ul>$rows</ul></div></div></div>""",
        )
    }
}
