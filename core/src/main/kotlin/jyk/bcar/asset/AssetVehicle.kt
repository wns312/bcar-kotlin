package jyk.bcar.asset

import java.net.URI

data class AssetVehicle(
    val carNumber: String,
    val detailPageNum: String,
    val imageUrls: List<String>,
) {
    fun imageRequests(baseUri: URI): List<AssetImageRequest> = imageUrls.mapIndexedNotNull { index, url ->
        url.takeIf(String::isNotBlank)?.let {
            AssetImageRequest(
                AssetSource("thebestcar:$detailPageNum", it, AssetType.VEHICLE_IMAGE, index, carNumber),
                baseUri,
            )
        }
    }
}
