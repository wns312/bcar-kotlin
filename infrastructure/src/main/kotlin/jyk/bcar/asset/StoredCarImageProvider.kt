package jyk.bcar.asset

/**
 * Reads an exact version only. First collection time cannot identify the current bytes of a URL
 * that changed and then reverted.
 */
class StoredCarImageProvider(
    private val references: AssetReferenceLookup,
    private val objects: AssetObjectReader,
) {
    suspend fun load(versions: List<AssetVersion>): List<CarUploadImage>? {
        val found = references.findExact(versions)
        if (found.size != versions.size) return null
        return versions.map { version ->
            val asset = found.getValue(version)
            val bytes = objects.read(asset) ?: return null
            val extension = when (asset.contentType) {
                "image/jpeg" -> "jpg"
                "image/png" -> "png"
                else -> return null
            }
            CarUploadImage(version.source.order, bytes, extension, asset.contentType)
        }
    }

    suspend fun compare(versions: List<AssetVersion>): ImageArchiveComparison {
        val found = references.findExact(versions)
        var matched = 0
        var unavailable = 0
        for (asset in found.values) {
            if (objects.read(asset) == null) unavailable++ else matched++
        }
        return ImageArchiveComparison(matched, versions.size - found.size, unavailable)
    }
}

data class ImageArchiveComparison(
    val matched: Int,
    val missingVersion: Int,
    val missingObject: Int,
)
