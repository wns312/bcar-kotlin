package jyk.bcar.geo

import java.net.URI
import java.time.Instant
import java.time.LocalDate
import java.time.YearMonth
import java.time.ZoneId

internal data class CatalogInput(
    val site: SiteInput,
    val listings: List<ListingInput>,
)

internal data class SiteInput(
    val baseUrl: String,
    val consultationUrl: String? = null,
    val consultationInbox: Boolean = false,
    val analyticsEnabled: Boolean = false,
)

internal data class ListingInput(
    val publicId: String? = null,
    val active: Boolean = false,
    val approvedForPublicDisplay: Boolean = false,
    val manufacturer: String? = null,
    val model: String? = null,
    val trim: String = "",
    val priceManwon: Int? = null,
    val mileageKm: Int? = null,
    val firstRegistration: String? = null,
    val fuel: String? = null,
    val body: String? = null,
    val verifiedAt: String? = null,
    val transmission: String = "",
    val color: String = "",
    val seats: Int? = null,
    val engine: String = "",
    val photos: List<PhotoInput> = emptyList(),
    val inspectionReport: InspectionReportInput? = null,
    val hasAccident: String? = null,
    val options: List<String> = emptyList(),
    val sourceListingId: String? = null,
)

internal data class InspectionReportInput(
    val pages: List<String> = emptyList(),
    val approvedForPublicDisplay: Boolean = false,
    val pageSha256: List<String> = emptyList(),
    val provenance: InspectionReportProvenance? = null,
)

internal data class InspectionReportProvenance(
    val form: String = "",
    val sourceListingId: String = "",
    val provider: String = "",
    val authorityReference: String = "",
    val issuedOn: String = "",
    val confirmedAt: String = "",
    val originalSha256: String = "",
    val originalVersion: String = "",
)

internal data class PhotoInput(
    val file: String,
    val alt: String,
    val approvedForPublicDisplay: Boolean = false,
    val tile: PhotoTile? = null,
)

internal enum class PhotoTile(
    val cssClass: String,
) {
    TOP_LEFT("photo-top-left"),
    TOP_RIGHT("photo-top-right"),
    BOTTOM_LEFT("photo-bottom-left"),
    BOTTOM_RIGHT("photo-bottom-right"),
}

internal data class PublicCatalog(
    val baseUrl: URI,
    val listings: List<PublicListing>,
    val sample: Boolean,
    val consultationUrl: URI?,
    val consultationInbox: Boolean,
    val analyticsEnabled: Boolean,
)

internal data class PublicListing(
    val id: String,
    val manufacturer: String,
    val model: String,
    val trim: String,
    val priceManwon: Int,
    val mileageKm: Int,
    val firstRegistration: YearMonth,
    val fuel: String,
    val body: String,
    val verifiedAt: Instant,
    val transmission: String,
    val color: String,
    val seats: Int?,
    val engine: String,
    val photos: List<PublicPhoto>,
    val inspectionReportPages: List<PublicInspectionPage>,
    val accidentStatus: AccidentStatus,
    val options: List<String>,
) {
    val name: String get() = "$manufacturer $model"
    val priceKrw: Long get() = priceManwon.toLong() * 10_000
    val path: String get() = "cars/$id/"

    fun inspectionPagePath(file: String): String = "reports/$id/$file"
}

internal data class PublicInspectionPage(
    val file: String,
    val sha256: String,
)

internal data class PublicPhoto(
    val file: String,
    val alt: String,
    val tile: PhotoTile?,
) {
    val path: String get() = "photos/$file"
}

internal enum class AccidentStatus(
    val label: String,
) {
    ACCIDENT("사고 있음"),
    NO_ACCIDENT("사고 없음"),
    UNKNOWN("미확인"),
}

internal class CatalogProjector(
    private val sample: Boolean = false,
) {
    fun project(input: CatalogInput): PublicCatalog {
        val site = input.site
        val url = URI.create(site.baseUrl.trim().trimEnd('/') + "/")
        require(
            url.scheme == "https" &&
                url.host != null &&
                url.rawUserInfo == null &&
                url.rawQuery == null &&
                url.rawFragment == null &&
                url.normalize() == url,
        ) { "The site base URL must be an absolute, normalized HTTPS URL" }
        val listings = input.listings.mapNotNull(::projectListing).sortedByDescending(PublicListing::verifiedAt)
        require(listings.distinctBy(PublicListing::id).size == listings.size) { "Duplicate public listing ID" }
        val consultationUrl = if (sample) null else site.consultationUrl.nonBlank()?.let(::parseConsultationUrl)
        val consultationInbox = !sample && site.consultationInbox
        val analyticsEnabled = !sample && site.analyticsEnabled
        require(!consultationInbox || consultationUrl == null) { "Use one consultation destination" }
        require(!(consultationInbox || analyticsEnabled) || url.rawPath == "/") { "Pages Functions require a root site URL" }
        return PublicCatalog(url, listings, sample, consultationUrl, consultationInbox, analyticsEnabled)
    }

    private fun parseConsultationUrl(value: String): URI {
        val url = URI.create(value)
        require(url.scheme.equals("https", ignoreCase = true) && url.host != null && url.rawUserInfo == null) {
            "The common consultation URL must be an absolute HTTPS URL without user information"
        }
        return url
    }

    private fun projectListing(input: ListingInput): PublicListing? {
        if (!input.active || !input.approvedForPublicDisplay) return null
        val id = input.publicId?.takeIf(publicIdPattern::matches) ?: return null
        val manufacturer = input.manufacturer.nonBlank() ?: return null
        val model = input.model.nonBlank() ?: return null
        val fuel = input.fuel.nonBlank() ?: return null
        val body = input.body.nonBlank() ?: return null
        val price = input.priceManwon?.takeIf { it > 0 } ?: return null
        val mileage = input.mileageKm?.takeIf { it >= 0 } ?: return null
        val firstRegistration = input.firstRegistration?.let { runCatching { YearMonth.parse(it) }.getOrNull() } ?: return null
        val verifiedAt = input.verifiedAt?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: return null
        val photos = input.photos.mapNotNull(::projectPhoto)
        if (photos.isEmpty()) return null

        return PublicListing(
            id,
            manufacturer,
            model,
            input.trim.trim(),
            price,
            mileage,
            firstRegistration,
            fuel,
            body,
            verifiedAt,
            input.transmission.trim(),
            input.color.trim(),
            input.seats?.takeIf { it > 0 },
            input.engine.trim(),
            photos,
            projectInspectionReport(input.inspectionReport, input.sourceListingId),
            when (input.hasAccident.nonBlank()) {
                "유사고" -> AccidentStatus.ACCIDENT
                "무사고" -> AccidentStatus.NO_ACCIDENT
                else -> AccidentStatus.UNKNOWN
            },
            input.options.mapNotNull { it.nonBlank() }.distinct(),
        )
    }

    private fun projectInspectionReport(input: InspectionReportInput?, sourceListingId: String?): List<PublicInspectionPage> {
        if (sample || input?.approvedForPublicDisplay != true) return emptyList()
        val source = input.provenance ?: return emptyList()
        val issued = runCatching { LocalDate.parse(source.issuedOn) }.getOrNull() ?: return emptyList()
        val confirmed = runCatching { Instant.parse(source.confirmedAt) }.getOrNull() ?: return emptyList()
        if (source.form != "KR_MOLIT_FORM_82" ||
            sourceListingId.isNullOrBlank() ||
            source.sourceListingId != sourceListingId ||
            source.provider !in reportProviders ||
            source.authorityReference.isBlank() ||
            source.originalVersion.isBlank() ||
            !sha256Pattern.matches(source.originalSha256) ||
            issued.isAfter(confirmed.atZone(koreaTime).toLocalDate())
        ) {
            return emptyList()
        }
        val pages = input.pages
        if (pages.any { !filePattern.matches(it) } ||
            pages.distinct().size != pages.size ||
            input.pageSha256.size != pages.size ||
            input.pageSha256.any { !sha256Pattern.matches(it) }
        ) {
            return emptyList()
        }
        return pages.zip(input.pageSha256, ::PublicInspectionPage)
    }

    private fun projectPhoto(input: PhotoInput): PublicPhoto? {
        if (!input.approvedForPublicDisplay) return null
        val alt = input.alt.nonBlank() ?: return null
        if (!filePattern.matches(input.file) || !sample && input.tile != null) return null
        return PublicPhoto(input.file, alt, input.tile)
    }

    private fun String?.nonBlank() = this?.trim()?.takeIf(String::isNotEmpty)

    private companion object {
        val publicIdPattern = Regex("[a-z][a-z0-9]{5,23}")
        val filePattern = Regex("[a-z0-9][a-z0-9_-]{0,79}\\.(?:webp|png|jpe?g)")
        val sha256Pattern = Regex("[0-9a-f]{64}")
        val reportProviders = setOf("issuer", "dealer", "authorized_supplier")
        val koreaTime: ZoneId = ZoneId.of("Asia/Seoul")
    }
}
