package jyk.bcar.asset

import java.io.IOException
import java.util.zip.ZipInputStream

sealed interface InspectionReportRepair {
    data object MissingOriginal : InspectionReportRepair

    data object UnusableOriginal : InspectionReportRepair

    data class Complete(
        val report: CollectedInspectionReport,
    ) : InspectionReportRepair

    data class MissingSnapshot(
        val reference: AssetReference,
        val bytes: ByteArray,
    ) : InspectionReportRepair
}

/** Reuse only an unambiguous original for the current vehicle and report URL. */
class InspectionReportReuse(
    private val history: suspend (AssetSource) -> List<AssetReference>,
    private val read: suspend (ArchivedAsset) -> ByteArray?,
) {
    suspend fun findComplete(source: AssetSource): CollectedInspectionReport? =
        (inspect(source) as? InspectionReportRepair.Complete)?.report

    suspend fun inspect(source: AssetSource): InspectionReportRepair {
        val references = history(source)
        val originals = references.filter { it.source == source }
        if (originals.isEmpty()) return InspectionReportRepair.MissingOriginal
        val original = originals.singleOrNull() ?: return InspectionReportRepair.UnusableOriginal
        val bytes = try {
            read(original.asset)
        } catch (_: IllegalArgumentException) {
            return InspectionReportRepair.UnusableOriginal
        } catch (_: IllegalStateException) {
            return InspectionReportRepair.UnusableOriginal
        } ?: return InspectionReportRepair.MissingOriginal
        if (original.asset.contentType in STANDALONE_TYPES) {
            return InspectionReportRepair.Complete(CollectedInspectionReport(original))
        }
        if (original.asset.contentType !in HTML_TYPES) return InspectionReportRepair.UnusableOriginal

        val snapshotSource = source.copy(type = AssetType.PERFORMANCE_REPORT_SNAPSHOT)
        for (snapshot in references.filter { it.source == snapshotSource }.sortedByDescending(AssetReference::collectedAt)) {
            if (snapshot.asset.contentType != "application/zip") continue
            val bundle = readOrMiss(snapshot.asset) ?: continue
            if (containsOriginal(bundle, bytes)) return InspectionReportRepair.Complete(CollectedInspectionReport(original, snapshot))
        }
        return InspectionReportRepair.MissingSnapshot(original, bytes)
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

    companion object {
        private val STANDALONE_TYPES = setOf("application/pdf", "image/jpeg", "image/png")
        private val HTML_TYPES = setOf("text/html", "application/xhtml+xml")

        fun hasOriginalWithoutSnapshot(source: AssetSource, references: List<AssetReference>): Boolean {
            val original = references.filter { it.source == source }.singleOrNull() ?: return false
            val snapshot = source.copy(type = AssetType.PERFORMANCE_REPORT_SNAPSHOT)
            return original.asset.contentType in HTML_TYPES &&
                references.none { it.source == snapshot && it.asset.contentType == "application/zip" }
        }
    }
}
