package jyk.bcar.asset

import com.fasterxml.jackson.databind.ObjectMapper
import jyk.bcar.automation.job.act.sources.detail.DetailExtractor
import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail
import jyk.bcar.port.DetailSourceUnavailable
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.jsoup.Jsoup
import org.jsoup.nodes.Document
import org.jsoup.nodes.Element
import org.jsoup.parser.Parser
import java.net.URI
import java.nio.charset.Charset
import java.time.Duration

private val sharedPhotoHosts = setOf("image.carmodoo.com", "photo.carmodoo.com")

enum class CarmodooAssetSite(
    val slug: String,
    host: String,
    val homeFeed: Boolean = false,
) {
    SUWONCAR("suwoncar", "www.suwoncar.com", homeFeed = true),
    GYEONGGICAR("gyeonggicar", "www.nanoomacar.com"),
    NO1_KCAR("no1-kcar", "www.xn--k-car-7e0th66ie5hnifb8i.com"),
    JYM("jym", "www.xn--299an00a3qhw7crzab9h.com"),
    MIDEUM("mideum", "www.xn--299at00a8pi1wbb7f.com"),
    POCARI("pocari", "pocaricar.com"),
    INSAENG("insaeng", "xn--299a129a6ye1vbbxg.com"),
    GOJUNYONG("gojunyong", "yong-car.com"),
    EUTTEUM("eutteum", "xn--299a49qonnwxbb7f.com"),
    HANGISA("hangisa", "xn--ok0bo46a57o.com"),
    ;

    val sourceKey = "carmodoo:$slug"
    val origin: URI = URI("https://$host")
    val siteHosts = setOf(host.removePrefix("www."), "www.${host.removePrefix("www.")}")
    val imageHosts = siteHosts + sharedPhotoHosts
}

class CarmodooAssetSource internal constructor(
    private val site: CarmodooAssetSite,
    private val read: suspend (URI) -> DownloadedAsset,
) {
    constructor(site: CarmodooAssetSite, gate: DynamoDbAssetRequestGate) : this(site, siteReader(site, gate))

    suspend fun readPage(page: Int, limit: Int): List<AssetVehicle> {
        require(page in 1..1000 && (!site.homeFeed || page == 1))
        require(limit in 1..20)
        val listing = read(site.origin.resolve(if (site.homeFeed) HOME_FEED else "$LIST?cho=1&page=$page"))
        val body = if (site.homeFeed) {
            val html = json.readTree(listing.bytes).path("onbox1")
            require(html.isTextual) { "The public vehicle feed is missing its listing panel" }
            html.asText()
        } else {
            val html = listing.html()
            val fragment = publicFragment.find(html)
            if (fragment == null) {
                html
            } else {
                val path = listing.uri.resolve(Parser.unescapeEntities(fragment.groupValues[1], true))
                require(path.host in site.siteHosts && path.rawPath == FRAGMENT && path.rawQuery == null)
                val query = Parser.unescapeEntities(fragment.groupValues[2], true)
                read(URI("$path?$query")).html()
            }
        }
        val listingIds = Jsoup
            .parse(body, listing.uri.toString())
            .select("a[href]")
            .mapNotNull { link ->
                val url = parseUri(link.absUrl("href")) ?: return@mapNotNull null
                url.takeIf { it.isSecure(site.siteHosts) && it.rawPath == DETAIL }?.listingId()
            }.distinct()

        return listingIds.take(limit).mapNotNull { listingId ->
            val response = try {
                read(site.origin.resolve("$DETAIL?m_no=$listingId"))
            } catch (ex: AssetSourceHttpException) {
                if (ex.status in setOf(404, 410)) return@mapNotNull null
                throw ex
            }
            activeListing(listingId, response)?.assets()
        }
    }

    internal suspend fun collectDetail(car: Car, extractor: DetailExtractor): CarDetail? {
        val listingId = car.detailPageNum.takeIf { listingNumber.matches("m_no=$it") } ?: return null
        val response = try {
            read(site.origin.resolve("$DETAIL?m_no=$listingId"))
        } catch (e: TimeoutCancellationException) {
            currentCoroutineContext().ensureActive()
            throw DetailSourceUnavailable("${site.sourceKey} detail request timed out", e)
        } catch (e: CancellationException) {
            throw e
        } catch (e: AssetSourceHttpException) {
            if (e.status == 404 || e.status == 410) return null
            throw DetailSourceUnavailable("${site.sourceKey} detail response HTTP ${e.status}", e)
        } catch (e: Exception) {
            throw DetailSourceUnavailable("${site.sourceKey} detail request failed (${e::class.simpleName})", e)
        }
        if (response.bytes.isEmpty()) {
            throw DetailSourceUnavailable("${site.sourceKey} detail response was empty", IllegalStateException("empty body"))
        }
        val listing = try {
            activeListing(listingId, response)
        } catch (_: IllegalArgumentException) {
            null
        } ?: return null
        if (listing.carNumber != car.carNumber.filterNot(Char::isWhitespace)) return null
        val detail = try {
            extractor.extract(listing.page)
        } catch (_: IllegalArgumentException) {
            return null
        } catch (_: IllegalStateException) {
            return null
        }
        val assets = listing.assets() ?: return null
        // Incremental collection and upload reuse the canonical shared photo URLs.
        val photos = assets.imageUrls.filter { URI(it).host == "image.carmodoo.com" }
        if (photos.isEmpty()) return null
        if (assets.inspectionReportUrl == null && detail.carCheckSrc.isNotBlank()) return null
        return detail.copy(images = photos, carCheckSrc = assets.inspectionReportUrl.orEmpty(), sourceKey = site.sourceKey)
    }

    private fun activeListing(listingId: String, response: DownloadedAsset): ActiveListing? {
        if (response.uri.rawPath != DETAIL || response.uri.listingId() != listingId) return null
        val page = Jsoup.parse(response.html(), response.uri.toString())
        val detail = page.selectFirst("#detail_box") ?: return null
        val summary = detail.selectFirst(".carContTop") ?: return null
        if (sold.containsMatchIn(summary.text())) return null
        val carNumber = summary
            .select("li")
            .singleOrNull { it.selectFirst(".tit")?.text() == "차량번호" }
            ?.selectFirst(".txt")
            ?.text()
            ?.filterNot(Char::isWhitespace)
            ?.takeIf(plate::matches) ?: return null
        return ActiveListing(listingId, carNumber, page, detail, response.uri)
    }

    private fun ActiveListing.assets(): AssetVehicle? {
        val images = detailBox
            .select("a[name^=#imageB] img[src]")
            .ifEmpty { detailBox.select("img[name^=small_img_][src]") }
            .mapNotNull { carmodooPhotoUrl(uri, it.attr("src"), site.imageHosts, expandThumbnail = true)?.toString() }
            .distinct()
            .take(40)
        val reportFrames = detailBox.select("iframe[src]").ifEmpty {
            page.select("iframe[src*=ck.carmodoo.com/carCheck/]")
        }
        val report = reportFrames
            .mapNotNull { frame ->
                val url = parseUri(frame.absUrl("src")) ?: return@mapNotNull null
                val source = AssetSource(site.sourceKey, url.toString(), AssetType.PERFORMANCE_REPORT, 0, carNumber)
                url.toString().takeIf { InspectionReportArchive.accepts(source) && url.rawQuery.split('&').any(checkNumber::matches) }
            }.distinct()
            .singleOrNull()
        if (images.isEmpty() && report == null) return null
        return AssetVehicle(carNumber, listingId, images, report, site.sourceKey)
    }

    private data class ActiveListing(
        val listingId: String,
        val carNumber: String,
        val page: Document,
        val detailBox: Element,
        val uri: URI,
    )

    private companion object {
        const val LIST = "/car/carList.html"
        const val FRAGMENT = "/car/_inc_carList.html"
        const val HOME_FEED = "/common/ajax/mainCarList.html"
        const val DETAIL = "/car/carView.html"
        val json = ObjectMapper()
        val publicFragment = Regex("""var p_url\s*=\s*"([^"]+)"\s*;\s*var p_data\s*=\s*"([^"]+)"""")
        val sold = Regex("판매\\s*(?:완료|종료)|거래\\s*완료")
        val plate = Regex("(?:[가-힣]{2})?[0-9]{2,3}[가-힣][0-9]{4}")
        val checkNumber = Regex("checkNum=.+")
        val listingNumber = Regex("m_no=([0-9]{1,18})")
        val charset = Regex("""charset\s*=\s*["']?([a-zA-Z0-9_-]+)""", RegexOption.IGNORE_CASE)

        fun URI.listingId() = rawQuery
            ?.split('&')
            ?.mapNotNull(listingNumber::matchEntire)
            ?.singleOrNull()
            ?.groupValues
            ?.get(1)

        fun DownloadedAsset.html(): String {
            val encoding = charset.find(contentType.orEmpty()) ?: charset.find(bytes.take(8192).toByteArray().toString(Charsets.ISO_8859_1))
            val name = encoding?.groupValues?.get(1)?.lowercase()
            val decoder = when (name) {
                "euc-kr", "ks_c_5601-1987", "cp949" -> Charset.forName("MS949")
                null -> Charsets.UTF_8
                else -> Charset.forName(name)
            }
            return bytes.toString(decoder)
        }

        fun siteReader(site: CarmodooAssetSite, gate: DynamoDbAssetRequestGate): suspend (URI) -> DownloadedAsset {
            val downloader = HttpAssetDownloader(site.siteHosts, 2 * 1024 * 1024, Duration.ofSeconds(12), requestGate = gate)
            return { url ->
                downloader.fetch(site.origin, url.toString()) { target ->
                    target.rawPath in setOf(LIST, FRAGMENT, HOME_FEED, DETAIL)
                }
            }
        }
    }
}

/** The same normalization is used for the mirror link and the original active listing's photo. */
fun carmodooPhotoUrl(base: URI, reference: String, hosts: Set<String>, expandThumbnail: Boolean = false): URI? {
    val resolved = parseUri(reference)?.let(base::resolve)?.normalize() ?: return null
    val host = resolved.host?.lowercase() ?: return null
    val allowed = resolved.isSecure(hosts) || (resolved.scheme == "http" && resolved.port in setOf(-1, 80))
    if (!allowed || host !in hosts || resolved.rawUserInfo != null || resolved.rawPath.contains("nophoto", ignoreCase = true)) return null
    val path = if (expandThumbnail && host == "image.carmodoo.com") resolved.rawPath.removeSuffix("__THUM") else resolved.rawPath
    if (path.isBlank() || resolved.toString().length > 2048) return null
    val query = resolved.rawQuery?.let { "?$it" }.orEmpty()
    return URI("https://$host$path$query")
}

val carmodooPrimaryDetailUri: URI = URI("https://thebestcar.kr/car/carView.html")

fun matchesCarmodooActiveVehicle(active: AssetVehicle, observed: AssetVehicle, site: CarmodooAssetSite): Boolean {
    if (active.carNumber != observed.carNumber || observed.sourceKey != site.sourceKey) return false
    if (observed.inspectionReportUrl != null && observed.inspectionReportUrl == active.inspectionReportUrl) return true
    val canonicalPhotos = active.imageUrls.mapNotNull { carmodooPhotoUrl(carmodooPrimaryDetailUri, it, sharedPhotoHosts) }.toSet()
    val sourcePhotos = observed.imageUrls.mapNotNull { carmodooPhotoUrl(site.origin, it, sharedPhotoHosts) }.toSet()
    return canonicalPhotos.intersect(sourcePhotos).size >= 2
}

private fun parseUri(value: String) = runCatching { URI(value) }.getOrNull()?.takeIf { value.isNotBlank() }

private fun URI.isSecure(hosts: Set<String>) = scheme == "https" &&
    host?.lowercase() in hosts &&
    rawUserInfo == null &&
    port in setOf(-1, 443)
