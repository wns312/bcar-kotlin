package jyk.bcar.asset

import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import java.io.ByteArrayOutputStream
import java.time.Instant
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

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

    @Test
    fun distinguishesMissingFilesFromInvalidOrAmbiguousOriginals() = runTest {
        assertEquals(InspectionReportRepair.MissingOriginal, InspectionReportReuse({ emptyList() }, { null }).inspect(source))
        assertEquals(InspectionReportRepair.MissingOriginal, InspectionReportReuse({ listOf(raw) }, { null }).inspect(source))
        val invalid = InspectionReportReuse({ listOf(raw) }, { error("checksum mismatch") })
        assertEquals(InspectionReportRepair.UnusableOriginal, invalid.inspect(source))
        val other = reference(source, "text/html", "other original".encodeToByteArray())
        val ambiguous = InspectionReportReuse({ listOf(raw, other) }, { error("Must not choose one version") })
        assertEquals(InspectionReportRepair.UnusableOriginal, ambiguous.inspect(source))
    }

    @Test
    fun plansAZipRebuildOnlyForAnHtmlOriginal() = runTest {
        val wrongBundle = snapshot("unrelated HTML".encodeToByteArray())
        val mismatch = reference(snapshotSource, "application/zip", wrongBundle)
        val bytes = mapOf(raw.asset to original, mismatch.asset to wrongBundle)
        val missing = assertIs<InspectionReportRepair.MissingSnapshot>(
            InspectionReportReuse({ listOf(raw, mismatch) }, bytes::get).inspect(source),
        )
        assertEquals(raw, missing.reference)
        assertContentEquals(original, missing.bytes)
        val pdfBytes = "%PDF-1.7".encodeToByteArray()
        val pdf = reference(source, "application/pdf", pdfBytes)
        val complete = InspectionReportReuse({ listOf(pdf) }, { pdfBytes }).inspect(source)
        assertEquals(InspectionReportRepair.Complete(CollectedInspectionReport(pdf)), complete)
    }

    @Test
    fun queuesOnlyCurrentUnambiguousHtmlReferencesWithoutAnExistingZipReference() {
        val zip = reference(snapshotSource, "application/zip", snapshot(original))
        val pdf = reference(source, "application/pdf", "%PDF-1.7".encodeToByteArray())
        val unrelatedZip = zip.copy(source = snapshotSource.copy(carNumber = "another"))
        assertTrue(InspectionReportReuse.hasOriginalWithoutSnapshot(source, listOf(raw)))
        assertTrue(InspectionReportReuse.hasOriginalWithoutSnapshot(source, listOf(raw, unrelatedZip)))
        for (references in listOf(emptyList(), listOf(pdf), listOf(raw, zip), listOf(raw, pdf))) {
            assertFalse(InspectionReportReuse.hasOriginalWithoutSnapshot(source, references))
        }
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
