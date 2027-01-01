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

    internal suspend fun collectDetail(
        car: Car,
        extractor: DetailExtractor,
        diagnostics: MirrorDiagnostics = MirrorDiagnostics(site),
    ): CarDetail? {
        diagnostics.attempts++
        val listingId = car.detailPageNum.takeIf { listingNumber.matches("m_no=$it") }
            ?: return diagnostics.miss(DetailMiss.INVALID_LISTING_ID)
        val response = try {
            read(site.origin.resolve("$DETAIL?m_no=$listingId"))
        } catch (e: TimeoutCancellationException) {
            currentCoroutineContext().ensureActive()
            throw DetailSourceUnavailable("${site.sourceKey} detail request timed out", e)
        } catch (e: CancellationException) {
            throw e
        } catch (e: AssetSourceHttpException) {
            if (e !is AssetSourcePausedException) {
                if (e.status == 404) return diagnostics.miss(DetailMiss.HTTP_404)
                if (e.status == 410) return diagnostics.miss(DetailMiss.HTTP_410)
            }
            throw e.asDetailFailure(site.sourceKey)
        } catch (e: Exception) {
            throw DetailSourceUnavailable("${site.sourceKey} detail request failed (${e::class.simpleName})", e)
        }
        if (response.bytes.isEmpty()) {
            throw DetailSourceUnavailable("${site.sourceKey} detail response was empty", IllegalStateException("empty body"))
        }
        val listing = try {
            activeListing(listingId, response, diagnostics)
        } catch (_: IllegalArgumentException) {
            return diagnostics.miss(DetailMiss.INVALID_DOCUMENT)
        } ?: return null
        if (listing.carNumber != car.carNumber.filterNot(Char::isWhitespace)) return diagnostics.miss(DetailMiss.PLATE_MISMATCH)
        val detail = try {
            extractor.extract(listing.page)
        } catch (e: CancellationException) {
            throw e
        } catch (_: IllegalArgumentException) {
            return diagnostics.miss(DetailMiss.EXTRACTOR_INVALID_ARGUMENT)
        } catch (_: IllegalStateException) {
            return diagnostics.miss(DetailMiss.EXTRACTOR_MISSING_VALUE)
        }
        val assets = listing.assets() ?: return diagnostics.miss(DetailMiss.NO_VALID_ASSETS)
        // Incremental collection and upload reuse the canonical shared photo URLs.
        val photos = assets.imageUrls.filter { URI(it).host == "image.carmodoo.com" }
        if (photos.isEmpty()) return diagnostics.miss(DetailMiss.NO_SHARED_PHOTO)
        val report = assets.inspectionReportUrl ?: listing.checkPaperLink(detail)
        if (report == null && detail.carCheckSrc.isNotBlank()) return diagnostics.miss(DetailMiss.INVALID_REPORT_URL)
        if (report != null && assets.inspectionReportUrl == null) diagnostics.jmeLinks++
        diagnostics.found++
        return detail.copy(
            images = photos,
            carCheckSrc = report.orEmpty(),
            sourceKey = site.sourceKey,
            optionEvidence = detail.optionEvidence?.copy(source = site.sourceKey),
        )
    }

    // Keep this listing link as metadata only. The archive has its own provider and document checks.
    private fun ActiveListing.checkPaperLink(detail: CarDetail): String? {
        if (detail.registerNumber != listingId || !checkPaper.matches(detail.carCheckSrc)) return null
        val frame = detailBox.select("iframe[name=carCheckIframe][src]").singleOrNull() ?: return null
        return detail.carCheckSrc.takeIf { it == frame.attr("src").trim() }
    }

    private fun activeListing(listingId: String, response: DownloadedAsset, diagnostics: MirrorDiagnostics? = null): ActiveListing? {
        if (response.uri.rawPath != DETAIL) return diagnostics?.miss(DetailMiss.PATH_MISMATCH)
        if (response.uri.listingId() != listingId) return diagnostics?.miss(DetailMiss.LISTING_ID_MISMATCH)
        val html = try {
            response.html(diagnostics)
        } catch (e: IllegalArgumentException) {
            if (diagnostics == null) throw e
            return diagnostics.miss(DetailMiss.UNSUPPORTED_CHARSET)
        }
        val page = Jsoup.parse(html, response.uri.toString())
        val detail = page.selectFirst("#detail_box") ?: return diagnostics?.miss(missingDetailReason(html))
        val summary = detail.selectFirst(".carContTop") ?: return diagnostics?.miss(DetailMiss.MISSING_SUMMARY)
        if (sold.containsMatchIn(summary.text())) return diagnostics?.miss(DetailMiss.SOLD)
        val carNumber = summary
            .select("li")
            .singleOrNull { it.selectFirst(".tit")?.text() == "차량번호" }
            ?.selectFirst(".txt")
            ?.text()
            ?.filterNot(Char::isWhitespace) ?: return diagnostics?.miss(DetailMiss.PLATE_FIELD_MISSING_OR_AMBIGUOUS)
        if (!plate.matches(carNumber)) return diagnostics?.miss(DetailMiss.INVALID_PLATE)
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
        private val unicodeEscape = Regex("""\\u([0-9a-fA-F]{4})""")

        // This public page is a 200 with a script alert, not a transport error or a sold vehicle.
        fun missingDetailReason(html: String): DetailMiss {
            if (html.length <= 4096 && "history.back(" in html) {
                val notice = unicodeEscape.replace(html) { match ->
                    val code = match.groupValues[1].toInt(16)
                    code.toChar().toString()
                }
                if ("잘못된 경로로 접근하였습니다" in notice) return DetailMiss.INVALID_PATH_NOTICE
            }
            return DetailMiss.MISSING_DETAIL_BOX
        }

        val sold = Regex("판매\\s*(?:완료|종료)|거래\\s*완료")
        val plate = Regex("(?:[가-힣]{2})?[0-9]{2,3}[가-힣][0-9]{4}")
        val checkNumber = Regex("checkNum=.+")
        val checkPaper = Regex("""https://checkpaper\.jmenetworks\.co\.kr/Service/CheckPaper\?checkNo=[0-9]{10}&print=0&iframe=1&key=""")
        val listingNumber = Regex("m_no=([0-9]{1,18})")
        val charset = Regex("""charset\s*=\s*["']?([a-zA-Z0-9_-]+)""", RegexOption.IGNORE_CASE)

        fun URI.listingId() = rawQuery
            ?.split('&')
            ?.mapNotNull(listingNumber::matchEntire)
            ?.singleOrNull()
            ?.groupValues
            ?.get(1)

        fun DownloadedAsset.html(diagnostics: MirrorDiagnostics? = null): String {
            val header = charset.find(contentType.orEmpty())?.groupValues?.get(1)
            val meta = charset.find(String(bytes, 0, minOf(bytes.size, 8192), Charsets.ISO_8859_1))?.groupValues?.get(1)
            val decoder = try {
                when (val name = (header ?: meta)?.lowercase()) {
                    "euc-kr", "ks_c_5601-1987", "cp949" -> Charset.forName("MS949")
                    null -> Charsets.UTF_8
                    else -> Charset.forName(name)
                }
            } catch (e: IllegalArgumentException) {
                diagnostics?.encoding(header, meta, null, bytes, null)
                throw e
            }
            return bytes.toString(decoder).also { diagnostics?.encoding(header, meta, decoder, bytes, it) }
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
