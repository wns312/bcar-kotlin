package jyk.bcar.asset

import java.net.URI
import java.time.Instant

data class AssetVehicle(
    val carNumber: String,
    val detailPageNum: String,
    val imageUrls: List<String>,
    val inspectionReportUrl: String? = null,
    val sourceKey: String = "thebestcar",
    val detailSourceKey: String? = null,
) {
    val listingId: String get() = "$sourceKey:$detailPageNum"

    // Detail provenance can differ from the listing namespace used by the archive.
    val collectionSourceKey: String get() = detailSourceKey ?: sourceKey

    fun photoListHash(): String = sha256Hex(
        buildString {
            for (url in imageUrls) append(url.length).append(':').append(url)
        }.encodeToByteArray(),
    )

    fun assetLinkFingerprint(): String = sha256Hex("${photoListHash()}\n${inspectionReportUrl.orEmpty()}".encodeToByteArray())

    fun imageSource(order: Int): AssetSource? =
        imageUrls.getOrNull(order)?.takeIf(String::isNotBlank)?.let {
            AssetSource(listingId, it, AssetType.VEHICLE_IMAGE, order, carNumber)
        }

    fun inspectionSource(): AssetSource? =
        inspectionReportUrl?.takeIf(String::isNotBlank)?.let {
            AssetSource(listingId, it, AssetType.PERFORMANCE_REPORT, 0, carNumber)
        }

    fun imageRequests(baseUri: URI): List<AssetImageRequest> =
        imageUrls.indices.mapNotNull { order -> imageSource(order)?.let { AssetImageRequest(it, baseUri) } }

    fun observedPhotos(observedAt: Instant, archived: List<AssetReference>): CurrentVehiclePhotos =
        CurrentVehiclePhotos(listingId, carNumber, photoListHash(), observedAt, archived.associate { it.source.order to it.asset.sha256 })
}
