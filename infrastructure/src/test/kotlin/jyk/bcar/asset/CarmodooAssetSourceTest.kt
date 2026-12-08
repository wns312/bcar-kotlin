package jyk.bcar.asset

import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import java.net.URI
import kotlin.test.assertEquals
import kotlin.test.assertFalse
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
}
