package jyk.bcar.asset

import java.io.IOException
import java.util.zip.ZipInputStream

/** Reuse only an unambiguous original for the current vehicle and report URL. */
class InspectionReportReuse(
    private val history: suspend (AssetSource) -> List<AssetReference>,
    private val read: suspend (ArchivedAsset) -> ByteArray?,
) {
    suspend fun findComplete(source: AssetSource): CollectedInspectionReport? {
        val references = history(source)
        val original = references.filter { it.source == source }.singleOrNull() ?: return null
        val bytes = readOrMiss(original.asset) ?: return null
        if (original.asset.contentType in STANDALONE_TYPES) return CollectedInspectionReport(original)
        if (original.asset.contentType !in HTML_TYPES) return null

        val snapshotSource = source.copy(type = AssetType.PERFORMANCE_REPORT_SNAPSHOT)
        for (snapshot in references.filter { it.source == snapshotSource }.sortedByDescending(AssetReference::collectedAt)) {
            if (snapshot.asset.contentType != "application/zip") continue
            val bundle = readOrMiss(snapshot.asset) ?: continue
            if (containsOriginal(bundle, bytes)) return CollectedInspectionReport(original, snapshot)
        }
        return null
    }

    private suspend fun readOrMiss(asset: ArchivedAsset): ByteArray? = try {
        read(asset)
    } catch (_: IllegalArgumentException) {
        null
    } catch (_: IllegalStateException) {
        null
    }

    private fun containsOriginal(bundle: ByteArray, original: ByteArray): Boolean = try {
        ZipInputStream(bundle.inputStream()).use { zip ->
            zip.nextEntry?.name == "original.html" &&
                zip.readNBytes(original.size + 1).contentEquals(original) &&
                zip.nextEntry?.name == "view.html" &&
                zip.read() != -1
        }
    } catch (_: IOException) {
        false
    }

    private companion object {
        val STANDALONE_TYPES = setOf("application/pdf", "image/jpeg", "image/png")
        val HTML_TYPES = setOf("text/html", "application/xhtml+xml")
    }
}
