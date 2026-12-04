package jyk.bcar.asset

/**
 * Reads an exact version only. First collection time cannot identify the current bytes of a URL
 * that changed and then reverted.
 */
class StoredCarImageProvider(
    private val references: AssetReferenceLookup,
    private val objects: AssetObjectReader,
) {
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
