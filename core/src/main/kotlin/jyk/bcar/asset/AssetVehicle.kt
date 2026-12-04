package jyk.bcar.asset

import java.net.URI

data class AssetVehicle(
    val carNumber: String,
    val detailPageNum: String,
    val imageUrls: List<String>,
) {
    fun imageSource(order: Int): AssetSource? =
        imageUrls.getOrNull(order)?.takeIf(String::isNotBlank)?.let {
            AssetSource("thebestcar:$detailPageNum", it, AssetType.VEHICLE_IMAGE, order, carNumber)
        }

    fun imageRequests(baseUri: URI): List<AssetImageRequest> =
        imageUrls.indices.mapNotNull { order -> imageSource(order)?.let { AssetImageRequest(it, baseUri) } }
}
