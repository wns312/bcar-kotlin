package jyk.bcar.asset

import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import java.io.ByteArrayOutputStream
import java.time.Instant
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import kotlin.test.assertEquals
import kotlin.test.assertNull

class InspectionReportReuseTest {
    private val source = AssetSource("source:123", "https://report.example/print", AssetType.PERFORMANCE_REPORT, 0, "test")
    private val original = "<html>original</html>".encodeToByteArray()
    private val raw = reference(source, "text/html", original)
    private val snapshotSource = source.copy(type = AssetType.PERFORMANCE_REPORT_SNAPSHOT)

    @Test
    fun pairsTheSnapshotWithTheCorrectOriginalAndIgnoresAnotherVehicle() = runTest {
        val bundle = snapshot(original)
        val unrelated = snapshot("different".encodeToByteArray())
        val good = reference(snapshotSource, "application/zip", bundle)
        val different = reference(snapshotSource, "application/zip", unrelated)
        val wrongVehicle = raw.copy(source = source.copy(carNumber = "another"))
        val bytes = mapOf(raw.asset to original, different.asset to unrelated, good.asset to bundle)
        val reuse = InspectionReportReuse({ listOf(wrongVehicle, raw, different, good) }, bytes::get)
        assertEquals(CollectedInspectionReport(raw, good), reuse.findComplete(source))
    }

    @Test
    fun doesNotReuseAnIncompleteOrAmbiguousReport() = runTest {
        val newer = reference(source, "text/html", "other original".encodeToByteArray())
        assertNull(InspectionReportReuse({ listOf(raw, newer) }, { error("Ambiguous original") }).findComplete(source))
        assertNull(InspectionReportReuse({ listOf(raw) }, { original }).findComplete(source))
        val pdf = reference(source, "application/pdf", "%PDF-1.7".encodeToByteArray())
        assertNull(InspectionReportReuse({ listOf(pdf) }, { null }).findComplete(source))
    }

    private fun reference(ref: AssetSource, type: String, bytes: ByteArray): AssetReference {
        val hash = sha256Hex(bytes)
        return AssetReference(ref, ArchivedAsset(hash, hash, type, bytes.size.toLong()), Instant.EPOCH)
    }

    private fun snapshot(bytes: ByteArray): ByteArray {
        val output = ByteArrayOutputStream()
        ZipOutputStream(output).use { zip ->
            zip.putNextEntry(ZipEntry("original.html"))
            zip.write(bytes)
            zip.closeEntry()
            zip.putNextEntry(ZipEntry("view.html"))
            zip.write(bytes)
            zip.closeEntry()
        }
        return output.toByteArray()
    }
}
