package jyk.bcar.asset

import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import java.net.URI
import java.time.Instant
import java.util.Base64
import java.util.zip.ZipInputStream
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class InspectionReportArchiveTest {
    private val root = URI("https://ck.carmodoo.com")
    private val source = AssetSource(
        "thebestcar:101",
        "$root/carCheck/carmodooPrint.do?access=private-example",
        AssetType.PERFORMANCE_REPORT,
        0,
        "123가4567",
    )
    private val original =
        """
        <!doctype html><html lang="ko"><head><link rel="stylesheet" href="/css/print.css"></head>
        <body><div>별지 제82호 서식</div><table><tr><th>② 자동차등록번호</th><td>123가4567</td></tr></table>
        <img src="/data/__check/report.png" alt="발급 서명">
        <script src="/js/report.js"></script><script>setInspectionData();</script></body></html>
        """.trimIndent().encodeToByteArray()
    private val png = Base64.getDecoder().decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQjukEAAHGARGADSbCAAAAAElFTkSuQmCC",
    )

    @Test
    fun preservesSourceBytesAndBuildsARepeatableOfflineArchive() = runTest {
        val stored = mutableMapOf<String, ByteArray>()
        val references = mutableListOf<AssetReference>()
        val css = "body { background-image: url('/data/__check/report.png') }".encodeToByteArray()
        val script = "function setInspectionData() { document.body.dataset.ready = 'yes' }".encodeToByteArray()
        val responses = mapOf(
            "/carCheck/carmodooPrint.do" to ("text/html;charset=UTF-8" to original),
            "/css/print.css" to ("text/css" to css),
            "/data/__check/report.png" to ("image/png" to png),
            "/js/report.js" to ("application/javascript" to script),
        )
        val requested = mutableListOf<URI>()
        var active = 0
        var maxActive = 0
        val collector = InspectionReportArchive(
            { base, url, permitted ->
                val uri = base.resolve(url)
                assertTrue(permitted(uri))
                requested += uri
                val (type, bytes) = responses.getValue(uri.path)
                if (uri.path != "/carCheck/carmodooPrint.do") {
                    active++
                    maxActive = maxOf(active, maxActive)
                    delay(20)
                    active--
                }
                DownloadedAsset(uri, bytes, type)
            },
            ArchiveAsset(
                InspectionReportArchive::canRetain,
                object : AssetArchiveStorage {
                    override suspend fun putIfAbsent(asset: ArchivedAsset, bytes: ByteArray) {
                        stored.putIfAbsent(asset.objectKey, bytes)
                    }
                },
                object : AssetReferenceRepository {
                    override suspend fun saveIfAbsent(reference: AssetReference): AssetReference {
                        references += reference
                        return reference
                    }
                },
                keyPrefix = "inspection/sha256",
            ),
            downloadConcurrency = 3,
        )
        val first = collector.collect(source)
        val second = collector.collect(source)
        assertEquals(first.original.asset, second.original.asset)
        val snapshot = checkNotNull(first.snapshot)
        assertEquals(snapshot.asset, second.snapshot?.asset)
        assertEquals(source, references.first().source)
        assertEquals(source.sourceUrl, references.first().fetchedUrl)
        assertEquals("text/html", first.original.asset.contentType)
        assertContentEquals(original, stored.getValue(first.original.asset.objectKey))
        assertEquals(AssetType.PERFORMANCE_REPORT_SNAPSHOT, snapshot.source.type)
        assertEquals("application/zip", snapshot.asset.contentType)
        val archive = stored.getValue(snapshot.asset.objectKey)
        assertEquals(sha256Hex(archive), snapshot.asset.sha256)
        val entries = ZipInputStream(archive.inputStream()).use { zip ->
            buildMap {
                while (true) {
                    val entry = zip.nextEntry ?: break
                    put(entry.name, zip.readBytes())
                }
            }
        }
        assertContentEquals(original, entries.getValue("original.html"))
        assertContentEquals(css, entries.getValue("source-assets/1.css"))
        assertContentEquals(png, entries.getValue("source-assets/2.png"))
        assertContentEquals(script, entries.getValue("source-assets/3.js"))
        assertTrue(entries.getValue("SHA256SUMS").decodeToString().contains(sha256Hex(original)))
        val view = entries.getValue("view.html").decodeToString()
        assertTrue(view.contains("sandbox=\"allow-scripts\""))
        assertTrue(view.contains("data:image/png;base64,"))
        assertTrue(view.contains("data:application/javascript;charset=UTF-8;base64,"))
        assertTrue(view.contains("setInspectionData()"))
        assertEquals(2, requested.count { it.path == "/data/__check/report.png" })
        assertEquals(3, maxActive)
    }

    @Test
    fun keepsTheOriginalWhenAnAttachmentIsNoLongerAvailable() = runTest {
        val saved = mutableListOf<AssetReference>()
        val collector = InspectionReportArchive(
            { base, url, permitted ->
                val uri = base.resolve(url)
                assertTrue(permitted(uri))
                if (uri.path != "/carCheck/carmodooPrint.do") throw AssetSourceHttpException(400, null)
                DownloadedAsset(uri, original, "text/html")
            },
            ArchiveAsset(
                InspectionReportArchive::canRetain,
                object : AssetArchiveStorage {
                    override suspend fun putIfAbsent(asset: ArchivedAsset, bytes: ByteArray) = assertContentEquals(original, bytes)
                },
                object : AssetReferenceRepository {
                    override suspend fun saveIfAbsent(reference: AssetReference): AssetReference = reference.also(saved::add)
                },
                keyPrefix = "inspection/sha256",
            ),
        )
        val partial = assertFailsWith<InspectionSnapshotException> { collector.collect(source) }
        assertEquals(400, (partial.cause as AssetSourceHttpException).status)
        assertEquals(listOf(partial.archivedOriginal), saved)
        assertEquals(sha256Hex(original), partial.archivedOriginal.asset.sha256)
    }

    @Test
    fun rebuildsOnlyTheSnapshotUsingTheArchivedHtmlAndApprovedDependencies() = runTest {
        val fetched = mutableListOf<String>()
        val saved = mutableListOf<AssetReference>()
        val printUrl = "$root/carCheck/carmodooPrint.do?issued=fixture"
        val reference = archivedOriginal(original).copy(fetchedUrl = printUrl)
        val collector = snapshotCollector(saved) { uri ->
            fetched += uri.path
            when (uri.path) {
                "/css/print.css" -> DownloadedAsset(uri, "body {}".encodeToByteArray(), "text/css")
                "/data/__check/report.png" -> DownloadedAsset(uri, png, "image/png")
                "/js/report.js" -> DownloadedAsset(uri, "void 0;".encodeToByteArray(), "text/javascript")
                else -> error("Unexpected request, including a fresh print page")
            }
        }
        val first = collector.rebuildSnapshot(reference, original)
        val second = collector.rebuildSnapshot(reference, original)
        assertEquals(reference, first.original)
        val snapshot = checkNotNull(first.snapshot)
        assertEquals(printUrl, snapshot.fetchedUrl)
        assertEquals(snapshot.asset, second.snapshot?.asset)
        assertEquals(List(2) { AssetType.PERFORMANCE_REPORT_SNAPSHOT }, saved.map { it.source.type })
        assertEquals(setOf("/css/print.css", "/data/__check/report.png", "/js/report.js"), fetched.toSet())
    }

    @Test
    fun archivesGifAttachmentsWithSpacesAndLeavesBlankImagePlaceholdersOffline() = runTest {
        val html = original
            .decodeToString()
            .replace("/data/__check/report.png", "/data/__check/report photo.gif")
            .replace("<img src=", "<img src=\" \" srcset=\"https://other.example/placeholder.gif\"><img src=")
            .encodeToByteArray()
        val gif = Base64.getDecoder().decode("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")
        var zipBytes = byteArrayOf()
        val requested = mutableListOf<URI>()
        val collector = InspectionReportArchive(
            { base, url, permitted ->
                val uri = base.resolve(url)
                assertTrue(permitted(uri))
                requested += uri
                when (uri.rawPath) {
                    "/css/print.css" -> DownloadedAsset(uri, "body {}".encodeToByteArray(), "text/css")
                    "/data/__check/report%20photo.gif" -> DownloadedAsset(uri, gif, "image/gif")
                    "/js/report.js" -> DownloadedAsset(uri, "void 0;".encodeToByteArray(), "text/javascript")
                    else -> error("Unexpected resource request")
                }
            },
            ArchiveAsset(
                InspectionReportArchive::canRetain,
                object : AssetArchiveStorage {
                    override suspend fun putIfAbsent(asset: ArchivedAsset, bytes: ByteArray) {
                        zipBytes = bytes
                    }
                },
                object : AssetReferenceRepository {
                    override suspend fun saveIfAbsent(reference: AssetReference): AssetReference = reference
                },
                keyPrefix = "inspection/sha256",
            ),
            downloadConcurrency = 3,
        )

        val report = collector.rebuildSnapshot(archivedOriginal(html), html)

        assertEquals("application/zip", report.snapshot?.asset?.contentType)
        assertEquals(3, requested.size)
        ZipInputStream(zipBytes.inputStream()).use { zip ->
            assertEquals("original.html", zip.nextEntry.name)
            assertContentEquals(html, zip.readBytes())
            assertEquals("view.html", zip.nextEntry.name)
            val view = zip.readBytes().decodeToString()
            assertTrue("data:image/gif;base64," in view)
            assertTrue("other.example" !in view)
        }
    }

    @Test
    fun leavesAnOriginalOnlyWhenTheSnapshotDependenciesAreUnsupportedOrMissing() = runTest {
        val saved = mutableListOf<AssetReference>()
        val collector = snapshotCollector(saved) { uri ->
            if (uri.path != "/css/print.css") throw AssetSourceHttpException(404, null)
            DownloadedAsset(uri, "body {}".encodeToByteArray(), "text/css")
        }
        val unsafe = original.decodeToString().replace("/css/print.css", "https://other.example/print.css").encodeToByteArray()
        val unsafeReference = archivedOriginal(unsafe)
        val invalid = assertFailsWith<InspectionSnapshotException> { collector.rebuildSnapshot(unsafeReference, unsafe) }
        assertEquals("unsupported_resource_url", invalid.reason)
        assertEquals(unsafeReference, invalid.archivedOriginal)
        val disallowedUrls = listOf(
            "//other.example/data/__check/report photo.gif",
            "/data/__check/%2e%2e/report photo.gif",
            "/images/check/report.gif",
        )
        for (url in disallowedUrls) {
            val disallowed = original.decodeToString().replace("/data/__check/report.png", url).encodeToByteArray()
            val error = assertFailsWith<InspectionSnapshotException> { collector.rebuildSnapshot(archivedOriginal(disallowed), disallowed) }
            assertEquals("unsupported_resource_url", error.reason)
        }
        val missing = assertFailsWith<InspectionSnapshotException> { collector.rebuildSnapshot(archivedOriginal(original), original) }
        assertEquals("source HTTP 404", missing.reason)
        assertTrue(saved.isEmpty())
    }

    @Test
    fun rejectsMismatchedArchivedBytesAndVehicleBeforeFetchingDependencies() = runTest {
        val collector = snapshotCollector(mutableListOf()) { error("No dependencies should be requested") }
        val reference = archivedOriginal(original)
        assertFailsWith<IllegalArgumentException> { collector.rebuildSnapshot(reference, ByteArray(original.size)) }
        val wrongVehicle = reference.copy(source = source.copy(carNumber = "999나9999"))
        assertFailsWith<IllegalArgumentException> { collector.rebuildSnapshot(wrongVehicle, original) }
    }

    private fun archivedOriginal(bytes: ByteArray): AssetReference {
        val hash = sha256Hex(bytes)
        return AssetReference(
            source,
            ArchivedAsset(hash, "inspection/sha256/${hash.take(2)}/$hash", "text/html", bytes.size.toLong()),
            Instant.EPOCH,
        )
    }

    private fun snapshotCollector(saved: MutableList<AssetReference>, download: (URI) -> DownloadedAsset) =
        InspectionReportArchive(
            { base, url, permitted -> base.resolve(url).also { assertTrue(permitted(it)) }.let(download) },
            ArchiveAsset(
                InspectionReportArchive::canRetain,
                object : AssetArchiveStorage {
                    override suspend fun putIfAbsent(asset: ArchivedAsset, bytes: ByteArray) = Unit
                },
                object : AssetReferenceRepository {
                    override suspend fun saveIfAbsent(reference: AssetReference): AssetReference = reference.also(saved::add)
                },
                keyPrefix = "inspection/sha256",
            ),
        )

    @Test
    fun rejectsALinkForADifferentVehicleBeforeDownloadingResources() = runTest {
        val collector = InspectionReportArchive(
            { base, url, permitted ->
                val uri = base.resolve(url)
                assertTrue(permitted(uri))
                assertEquals("/carCheck/carmodooPrint.do", uri.path)
                DownloadedAsset(uri, original, "text/html")
            },
            ArchiveAsset(
                InspectionReportArchive::canRetain,
                object : AssetArchiveStorage {
                    override suspend fun putIfAbsent(asset: ArchivedAsset, bytes: ByteArray) =
                        error("Do not store another vehicle's document")
                },
                object : AssetReferenceRepository {
                    override suspend fun saveIfAbsent(reference: AssetReference): AssetReference =
                        error("Do not link another vehicle's document")
                },
            ),
        )
        assertFailsWith<IllegalArgumentException> { collector.collect(source.copy(carNumber = "999나9999")) }
        assertFailsWith<IllegalArgumentException> { collector.collect(source.copy(sourceUrl = "https://other.example/fake")) }
    }
}
