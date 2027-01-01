package jyk.bcar.geo

import java.net.URI
import java.time.Instant
import java.time.YearMonth

internal data class CatalogInput(
    val site: SiteInput,
    val listings: List<ListingInput>,
    val reusedInspectionViews: Set<String> = emptySet(),
    val listingNumbers: Map<String, String> = emptyMap(),
    val reusedDetails: Set<String> = emptySet(),
)

internal data class SiteInput(
    val baseUrl: String,
    val consultationUrl: String? = null,
    val consultationInbox: Boolean = false,
    val analyticsEnabled: Boolean = false,
    val business: Map<String, String> = emptyMap(),
    val marginVersion: String = "default",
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
    val inspectionArchive: InspectionArchiveInput? = null,
    val options: List<String> = emptyList(),
    val sourceListingId: String? = null,
    val modelYear: Int? = null,
    val disclosureCheckedAt: String? = null,
    val registrationNumber: String? = null,
    val presentationNumber: String? = null,
    val hasSeizure: Boolean? = null,
    val hasMortgage: Boolean? = null,
    val seller: Map<String, String> = emptyMap(),
    val sellingPriceManwon: Long? = null,
    val optionReviewRequired: Boolean = false,
)

internal data class InspectionReportInput(
    val pages: List<String> = emptyList(),
    val pageSha256: List<String> = emptyList(),
    val provenance: InspectionReportProvenance? = null,
)

internal data class InspectionReportProvenance(
    val form: String = "",
    val sourceListingId: String = "",
    val originalSha256: String = "",
)

internal data class InspectionArchiveInput(
    val sourceListingId: String,
    val original: InspectionArchiveFile,
    val snapshot: InspectionArchiveFile? = null,
    val history: InspectionHistoryInput? = null,
)

internal data class InspectionHistoryInput(
    val accident: String? = null,
    val simpleRepair: String? = null,
    val repairs: List<PartRepair> = emptyList(),
)

internal data class PartRepair(
    val part: String,
    val code: String,
)

internal data class InspectionArchiveFile(
    val file: String,
    val sha256: String,
    val contentType: String,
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
    val business: Map<String, String> = emptyMap(),
    val listingNumbers: Map<String, String> = emptyMap(),
    val marginVersion: String = "default",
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
    val inspectionArchive: InspectionArchiveInput?,
    val options: List<String>,
    val modelYear: Int? = null,
    val disclosureCheckedAt: Instant? = null,
    val registrationNumber: String? = null,
    val presentationNumber: String? = null,
    val hasSeizure: Boolean? = null,
    val hasMortgage: Boolean? = null,
    val seller: Map<String, String> = emptyMap(),
    val sellingPriceManwon: Long? = null,
    val optionReviewRequired: Boolean = false,
) {
    val accidentStatus get() = InspectionStatus.from(inspectionArchive?.history?.accident)
    val simpleRepairStatus get() = InspectionStatus.from(inspectionArchive?.history?.simpleRepair)
    val partRepairs get() = inspectionArchive?.history?.repairs.orEmpty()
    val name: String get() = "$manufacturer $model"
    val fullName: String get() = if (trim.isEmpty()) name else "$name $trim"
    val priceKrw: Long get() = priceManwon.toLong() * 10_000
    val path: String get() = "cars/$id/"

    fun inspectionPagePath(file: String): String = "reports/$id/$file"

    val inspectionViewerPath get() = inspectionPagePath("index.html")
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

    fun cardFile(publicSite: Boolean): String = if (publicSite) "cards-v1/${file.substringBefore('.')}.webp" else file
}

internal enum class InspectionStatus(
    val label: String,
) {
    PRESENT("있음"),
    ABSENT("없음"),
    UNKNOWN("미확인"),
    ;

    companion object {
        fun from(value: String?): InspectionStatus = entries.firstOrNull { it.label == value } ?: UNKNOWN
    }
}

internal class CatalogProjector(
    private val sample: Boolean = false,
    private val allowMissingPhotos: Boolean = false,
    private val inspectionSnapshotsOnly: Boolean = false,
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
        val numbers = input.listingNumbers
        if (numbers.isNotEmpty()) {
            val pattern = Regex("[1-9][0-9]{6}")
            require(numbers.all { (key, value) -> publicIdPattern.matches(key) && pattern.matches(value) })
            require(numbers.values.toSet().size == numbers.size) { "Duplicate listing number" }
            require(listings.all { it.id in numbers }) { "Missing listing number" }
        }
        return PublicCatalog(
            url,
            listings,
            sample,
            consultationUrl,
            consultationInbox,
            analyticsEnabled,
            site.business,
            numbers,
            site.marginVersion,
        )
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
        val sourceMake = input.manufacturer.nonBlank() ?: return null
        val sourceTitle = input.model.nonBlank() ?: return null
        // The feed sometimes splits this manufacturer at the space inside its alias.
        val (manufacturer, title) = if (sourceMake == "신위안(제이스" && sourceTitle.startsWith("모빌리티) ")) {
            "신위안(제이스 모빌리티)" to sourceTitle.substringAfter(' ').trimStart()
        } else {
            sourceMake to sourceTitle
        }
        val (model, trim) = modelAndTrim(manufacturer, title, input.trim)
        val fuel = input.fuel.nonBlank() ?: return null
        val body = input.body.nonBlank() ?: return null
        val price = input.priceManwon?.takeIf { it > 0 } ?: return null
        val mileage = input.mileageKm?.takeIf { it >= 0 } ?: return null
        val firstRegistration = input.firstRegistration?.let { runCatching { YearMonth.parse(it) }.getOrNull() } ?: return null
        val verifiedAt = input.verifiedAt?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: return null
        val photos = input.photos.mapNotNull(::projectPhoto)
        if (photos.isEmpty() && (!allowMissingPhotos || input.photos.isNotEmpty())) return null

        return PublicListing(
            id,
            manufacturer,
            model,
            trim,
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
            if (inspectionSnapshotsOnly) emptyList() else projectInspectionReport(input.inspectionReport, input.sourceListingId),
            projectInspectionArchive(input.inspectionArchive, input.sourceListingId),
            input.options.mapNotNull { it.nonBlank() }.distinct(),
            input.modelYear?.takeIf { it in 1900..2099 },
            input.disclosureCheckedAt?.let { runCatching { Instant.parse(it) }.getOrNull() },
            input.registrationNumber.nonBlank(),
            input.presentationNumber.nonBlank(),
            input.hasSeizure,
            input.hasMortgage,
            input.seller,
            input.sellingPriceManwon,
            input.optionReviewRequired,
        )
    }

    private fun projectInspectionReport(input: InspectionReportInput?, sourceListingId: String?): List<PublicInspectionPage> {
        if (sample || input == null) return emptyList()
        val source = input.provenance ?: return emptyList()
        if (source.form != "KR_MOLIT_FORM_82" ||
            sourceListingId.isNullOrBlank() ||
            source.sourceListingId != sourceListingId ||
            !sha256Pattern.matches(source.originalSha256)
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

    private fun projectInspectionArchive(input: InspectionArchiveInput?, sourceListingId: String?): InspectionArchiveInput? {
        if (sample || input == null || sourceListingId.isNullOrBlank() || input.sourceListingId != sourceListingId) return null
        val extension = reportExtensions[input.original.contentType] ?: return null
        if (!input.original.isValid(extension)) return null
        val snapshot = input.snapshot?.takeIf {
            extension == "html" && it.contentType == "application/zip" && it.isValid("zip")
        }
        if (inspectionSnapshotsOnly && snapshot == null) return null
        return input.copy(snapshot = snapshot)
    }

    private fun InspectionArchiveFile.isValid(extension: String): Boolean =
        reportFilePattern.matches(file) && file.substringAfterLast('.') == extension && sha256Pattern.matches(sha256)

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
        val reportFilePattern = Regex("[a-z0-9][a-z0-9_-]{0,79}\\.(?:html|pdf|jpg|png|zip)")
        val reportExtensions = mapOf(
            "text/html" to "html",
            "application/xhtml+xml" to "html",
            "application/pdf" to "pdf",
            "image/jpeg" to "jpg",
            "image/png" to "png",
        )
    }
}
