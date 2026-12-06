package jyk.bcar.geo

import java.net.URI
import java.time.Instant
import java.time.YearMonth

internal data class CatalogInput(
    val site: SiteInput,
    val listings: List<ListingInput>,
)

internal data class SiteInput(
    val baseUrl: String,
    val consultationUrl: String? = null,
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
)

internal data class InspectionReportInput(
    val pages: List<String> = emptyList(),
    val approvedForPublicDisplay: Boolean = false,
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
    val inspectionReportPages: List<String>,
    val accidentStatus: AccidentStatus,
    val options: List<String>,
) {
    val name: String get() = "$manufacturer $model"
    val priceKrw: Long get() = priceManwon.toLong() * 10_000
    val path: String get() = "cars/$id/"

    fun inspectionPagePath(file: String): String = "reports/$id/$file"
}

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
        return PublicCatalog(url, listings, sample, consultationUrl)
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
            projectInspectionReport(input.inspectionReport),
            when (input.hasAccident.nonBlank()) {
                "유사고" -> AccidentStatus.ACCIDENT
                "무사고" -> AccidentStatus.NO_ACCIDENT
                else -> AccidentStatus.UNKNOWN
            },
            input.options.mapNotNull { it.nonBlank() }.distinct(),
        )
    }

    private fun projectInspectionReport(input: InspectionReportInput?): List<String> {
        if (input?.approvedForPublicDisplay != true) return emptyList()
        val pages = input.pages
        if (pages.any { !filePattern.matches(it) } || pages.distinct().size != pages.size) return emptyList()
        return pages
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
    }
}
