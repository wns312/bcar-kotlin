package jyk.bcar.asset

/**
 * Reads an exact version only. First collection time cannot identify the current bytes of a URL
 * that changed and then reverted.
 */
class StoredCarImageProvider(
    private val references: AssetReferenceLookup,
    private val objects: AssetObjectReader,
) {
    internal suspend fun load(versions: List<AssetVersion>): ArchivedPhotoLoad {
        val found = references.findExact(versions)
        val missing = versions.firstOrNull { it !in found }
        if (missing != null) {
            return ArchivedPhotoLoad.Unavailable(ArchiveFallbackReason.REFERENCE_MISSING, missing.source.order)
        }
        val images = versions.map { version ->
            val asset = found.getValue(version)
            val extension = when (asset.contentType) {
                "image/jpeg" -> "jpg"
                "image/png" -> "png"
                else -> return ArchivedPhotoLoad.Unavailable(ArchiveFallbackReason.UNSUPPORTED_CONTENT_TYPE, version.source.order)
            }
            val bytes = objects.read(asset)
                ?: return ArchivedPhotoLoad.Unavailable(ArchiveFallbackReason.OBJECT_MISSING, version.source.order)
            CarUploadImage(version.source.order, bytes, extension, asset.contentType)
        }
        return ArchivedPhotoLoad.Ready(images)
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

internal sealed interface ArchivedPhotoLoad {
    data class Ready(
        val images: List<CarUploadImage>,
    ) : ArchivedPhotoLoad

    data class Unavailable(
        val reason: ArchiveFallbackReason,
        val order: Int? = null,
    ) : ArchivedPhotoLoad
}

internal enum class ArchiveFallbackReason {
    CURRENT_VERSION_UNAVAILABLE,
    VERSION_MISMATCH,
    REFERENCE_MISSING,
    OBJECT_MISSING,
    UNSUPPORTED_CONTENT_TYPE,
    TIMEOUT,
    READ_ERROR,
}

data class ImageArchiveComparison(
    val matched: Int,
    val missingVersion: Int,
    val missingObject: Int,
)
