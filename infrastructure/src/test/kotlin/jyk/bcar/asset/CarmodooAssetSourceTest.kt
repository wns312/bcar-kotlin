package jyk.bcar.asset

import jyk.bcar.automation.job.act.sources.detail.DetailExtractor
import jyk.bcar.domain.Car
import jyk.bcar.port.DetailCarSource
import jyk.bcar.port.DetailFailureOrigin
import jyk.bcar.port.DetailFallbackPaused
import jyk.bcar.port.DetailHttpFailure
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
    fun sharedInventoryUsesOneGatedShardPerVerifiedSite() {
        assertEquals(listOf("no1-kcar", "jym"), (0..1).map { CarmodooDetailCarSource.siteForShard(it, 2)?.slug })
        assertTrue(CarmodooDetailCarSource.supportsGatedRefresh(2))
        assertTrue(CarmodooDetailCarSource.supportsGatedRefresh(7))
        assertFalse(CarmodooDetailCarSource.supportsGatedRefresh(1))
        assertNull(CarmodooDetailCarSource.siteForShard(2, 2))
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
        assertEquals(site.sourceKey, collected.optionEvidence?.source)
        assertEquals(1, collected.optionEvidence?.checked)
        assertEquals("2019-03", collected.modelYear)
        assertEquals(listOf(photo, rear), collected.images)
        assertEquals(report, collected.carCheckSrc)
        assertEquals("매매알선", collected.tradeType)
        assertEquals("예시모터스", collected.sellingDealer)
    }

    @Test
    fun keepsCheckPaperLinksOnlyForTheMatchingListingAndNamedFrame() = runTest {
        val site = CarmodooAssetSite.JYM
        val stats = MirrorDiagnostics(site)
        val link = "https://checkpaper.jmenetworks.co.kr/Service/CheckPaper?checkNo=1234567890&print=0&iframe=1&key="
        val frame = """<iframe name="carCheckIframe" src="$link"></iframe>"""
        val html = matchingDetail()
            .replace("등록-77", "33")
            .replace("""<iframe src="$report"></iframe>""", "")
            .replaceFirst("<img name=", "$frame<img name=")
        val extractor = DetailExtractor()

        suspend fun collect(page: String) = CarmodooAssetSource(site) { url ->
            DownloadedAsset(url, page.encodeToByteArray(), null)
        }.collectDetail(draft(), extractor, stats)

        val result = checkNotNull(collect(html.replace("&", "&amp;")))
        assertEquals(link, result.carCheckSrc)
        assertEquals(listOf(photo, rear), result.images)
        assertTrue(stats.drain().contains("jmeLinks=1"))
        assertTrue(stats.drain().contains("jmeLinks=0"))

        val invalid = listOf(
            html.replace("carCheckIframe", "banner"),
            html.replace(frame, frame + frame),
            html.replace(">33<", ">34<"),
            html.replace("https://", "http://"),
            html.replace("jmenetworks.co.kr", "jmenetworks.co.kr.invalid"),
            html.replace("jmenetworks.co.kr", "jmenetworks.co.kr@other.invalid"),
            html.replace("/CheckPaper?", "/Other?"),
            html.replace("1234567890", "1234"),
            html.replace("&key=", "&key=secret"),
            html.replace("&key=", "&key=&checkNo=1234567890"),
        )
        for (page in invalid) assertNull(collect(page))
        val summary = stats.drain()
        assertTrue(summary.contains("INVALID_REPORT_URL=" + invalid.size))
        assertFalse(summary.contains("1234567890"))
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
        val http = assertFailsWith<DetailHttpFailure> { throttledSource.collect(vehicle) }
        assertEquals(DetailFailureOrigin.HTTP, http.origin)
        assertTrue(http.retryAfterPresent && http.paused)
        val paused = CarmodooAssetSource(site) { throw AssetSourcePausedException(429) }
        val blockedSource = CarmodooDetailCarSource({ paused.collectDetail(it, extractor) }, primary)
        val gate = assertFailsWith<DetailHttpFailure> { blockedSource.collect(vehicle) }
        assertEquals(DetailFailureOrigin.GATE, gate.origin)
        assertFalse(gate.retryAfterPresent)
        assertEquals(429, gate.status)
        assertEquals(1, fallbackCalls)
    }

    @Test
    fun pausedFallbackIsNotContactedAgainAndOtherListingsStillUseTheirOwnSource() = runTest {
        for (status in listOf(403, 429)) {
            var calls = 0
            val found = DetailExtractor().extract(org.jsoup.Jsoup.parse(matchingDetail()))
            val stats = MirrorDiagnostics(CarmodooAssetSite.JYM)
            val source = CarmodooDetailCarSource(
                { car -> found.takeIf { car.detailPageNum == "44" } },
                DetailCarSource {
                    calls++
                    if (status == 403) throw DetailSourceUnavailable("thebestcar", AssetSourceHttpException(status, null))
                    throw AssetSourcePausedException(status).asDetailFailure("thebestcar")
                },
                stats,
            )
            repeat(2) {
                val pause = assertFailsWith<DetailFallbackPaused> { source.collect(draft()) }
                assertEquals(status, pause.status)
                val expected = if (status == 403) DetailFailureOrigin.HTTP else DetailFailureOrigin.GATE
                assertEquals(expected, (pause.cause as DetailHttpFailure).origin)
            }
            assertTrue(source.drainDiagnostics().orEmpty().contains("fallbackAttempts=1 fallbackFound=0"))
            assertEquals(found, source.collect(draft().copy(detailPageNum = "44")))
            assertEquals(1, calls)
        }
    }

    @Test
    fun diagnosticsSeparateMissReasonsAndNeverLogResponseOrVehicleValues() = runTest {
        val site = CarmodooAssetSite.POCARI
        val stats = MirrorDiagnostics(site)
        val extractor = DetailExtractor()
        val html = matchingDetail()

        suspend fun miss(
            body: String = html,
            path: String? = null,
            id: String = "33",
            http: Int? = null,
            contentType: String? = null,
        ) {
            val source = CarmodooAssetSource(site) { url ->
                if (http != null) throw AssetSourceHttpException(http, null)
                DownloadedAsset(path?.let(url::resolve) ?: url, body.encodeToByteArray(), contentType)
            }
            assertNull(source.collectDetail(draft().copy(detailPageNum = id), extractor, stats))
        }
        miss(id = "secret")
        miss(http = 404)
        miss(http = 410)
        miss(path = "/car/carList.html")
        miss(path = "/car/carView.html?m_no=44")
        miss(contentType = "text/html; charset=secret")
        repeat(2) { miss("<html>secret</html>") }
        val alert = "잘못된 경로로 접근하였습니다.".map { "\\u%04x".format(it.code) }.joinToString("")
        miss("""<meta charset="UTF-8"><script>alert("$alert");history.back();</script>""")
        miss(html.replace("carContTop", "changed"))
        miss(html.replace("대형", "판매 완료"))
        miss(html.replace("차량번호", "changed"))
        miss(html.replace("12가1234", "hidden"))
        miss(html.replace("12가1234", "34나5678"))
        miss(html.replace("배기량", "엔진"))
        miss(detail)
        miss(html.replace("image.carmodoo.com", "other.invalid").replace(report, ""))
        miss(html.replace("image.carmodoo.com", "photo.carmodoo.com"))
        miss(html.replace("<img name=", "<iframe src='https://other.invalid/secret'></iframe><img name="))
        val summary = stats.drain()
        assertTrue(summary.contains("source=carmodoo:pocari attempts=19 found=0 misses=19"), summary)
        for (reason in DetailMiss.entries - DetailMiss.INVALID_DOCUMENT) {
            val n = if (reason == DetailMiss.MISSING_DETAIL_BOX) 2 else 1
            assertTrue(summary.contains("$reason=$n"), summary)
        }
        for (privateValue in listOf("secret", "12가1234", "other.invalid", "예시모터스", "checkNum")) {
            assertFalse(summary.contains(privateValue))
        }
        assertTrue(stats.drain().contains("attempts=0 found=0 misses=0"))
    }

    @Test
    fun encodingDiagnosticsPreserveTheOriginalDecoderAndDistinguishTheSevenSites() = runTest {
        for (shard in 0..6) {
            val site = requireNotNull(CarmodooDetailCarSource.siteForShard(shard, 7))
            val stats = MirrorDiagnostics(site)
            val html = matchingDetail()

            suspend fun collect(bytes: ByteArray, type: String?) = CarmodooAssetSource(site) { url ->
                DownloadedAsset(url, bytes, type)
            }.collectDetail(draft(), DetailExtractor(), stats)
            val utf8 = ("<meta charset='utf-8'>" + html).encodeToByteArray()
            assertEquals(site.sourceKey, collect(utf8, null)?.sourceKey)
            assertNull(collect(utf8, "text/html; charset=EUC-KR"))
            assertEquals(site.sourceKey, collect(html.toByteArray(charset("MS949")), "text/html; charset=cp949")?.sourceKey)
            assertNull(collect(byteArrayOf(0xff.toByte()), "text/html; charset=utf-8"))
            val summary = stats.drain()
            assertTrue(summary.contains("source=${site.sourceKey} attempts=4 found=2 misses=2"), summary)
            assertTrue(summary.contains("header=KR,meta=UTF-8,selected=KR,detected=UTF-8,mismatch=true,replaced=true"), summary)
            assertTrue(summary.contains("selected=KR,detected=EUC-KR,mismatch=false"), summary)
            assertTrue(summary.contains("detected=INVALID,mismatch=true,replaced=true"), summary)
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
            """<div class="right"><div><div class="carContTop"><ul>$rows</ul></div></div></div>
            <table class="detail_category"><tr><td><img src="/checkbox_checked.gif"><span>열선</span></td></tr></table>""",
        )
    }
}
