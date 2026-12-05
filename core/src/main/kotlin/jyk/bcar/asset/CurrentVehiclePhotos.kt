package jyk.bcar.asset

import java.time.Instant

data class CurrentVehiclePhotos(
    val listingId: String,
    val carNumber: String,
    val photoListHash: String,
    val observedAt: Instant,
    val versionsByOrder: Map<Int, String>,
)

fun interface CurrentVehiclePhotoWriter {
    /** Record a vehicle's completed observation. An older observation must not overwrite a newer one. */
    suspend fun saveCurrent(photos: CurrentVehiclePhotos)
}

fun interface CurrentVehiclePhotoLookup {
    /** Return every requested version in photo order when the archive can identify a complete set. */
    suspend fun findCurrent(vehicle: AssetVehicle, sources: List<AssetSource>): List<AssetVersion>?
}
