package jyk.bcar.asset

import ch.qos.logback.classic.Logger
import ch.qos.logback.classic.spi.ILoggingEvent
import ch.qos.logback.core.read.ListAppender
import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import org.mockito.Mockito.mock
import org.mockito.Mockito.`when`
import org.slf4j.LoggerFactory
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertSame
import kotlin.test.assertTrue

class ArchiveFirstCarImageProviderTest {
    @Test
    fun loadsTheWholeOrderedPhotoSetFromR2OrFallsBackToTheSourcePhotoSet() = runTest {
        val urls = listOf("/front.jpg", "/inside.png", "/unused.jpg")
        val detail = mock(CarDetail::class.java)
        `when`(detail.images).thenReturn(urls)
        val car = mock(Car::class.java)
        `when`(car.detail).thenReturn(detail)
        `when`(car.carNumber).thenReturn("12가1234")
        `when`(car.detailPageNum).thenReturn("123")
        `when`(car.isActive).thenReturn(true)
        val bytes = listOf(byteArrayOf(1, 2), byteArrayOf(3, 4))
        val fallbackImages = listOf(CarUploadImage(0, byteArrayOf(5), "jpg"))
        var missingObject = false
        var sourceCalls = 0
        val objects = listOf(
            ArchivedAsset(sha256Hex(bytes[0]), "front", "image/jpeg", 2),
            ArchivedAsset(sha256Hex(bytes[1]), "inside", "image/png", 2),
        )

        fun provider(requireArchive: Boolean) = ArchiveFirstCarImageProvider(
            { _, _ ->
                sourceCalls++
                fallbackImages
            },
            { vehicle, sources ->
                assertEquals("thebestcar:123", vehicle.listingId)
                assertEquals(urls.take(2), sources.map(AssetSource::sourceUrl))
                sources.mapIndexed { i, source -> AssetVersion(source, objects[i].sha256) }
            },
            StoredCarImageProvider(
                { versions -> versions.reversed().associateWith { objects[it.source.order] } },
                { asset -> if (missingObject && asset.objectKey == "inside") null else bytes[objects.indexOf(asset)] },
            ),
            requireArchive = requireArchive,
        )
        val set = provider(requireArchive = true).load(car, 2)
        assertEquals(0, sourceCalls)
        assertEquals(listOf(0, 1), set.map(CarUploadImage::order))
        assertEquals(listOf("image/jpeg", "image/png"), set.map(CarUploadImage::contentType))
        assertContentEquals(bytes[0], set[0].bytes)
        assertContentEquals(bytes[1], set[1].bytes)

        missingObject = true
        assertFailsWith<IllegalStateException> { provider(requireArchive = true).load(car, 2) }
        assertEquals(0, sourceCalls)
        assertSame(fallbackImages, provider(requireArchive = false).load(car, 2))
        assertEquals(1, sourceCalls)
    }

    @Test
    fun `logs why the archive was unavailable without changing photo selection`() = runTest {
        val detail = mock(CarDetail::class.java)
        `when`(detail.images).thenReturn(listOf("/front.jpg"))
        val car = mock(Car::class.java)
        `when`(car.detail).thenReturn(detail)
        `when`(car.carNumber).thenReturn("12가1234")
        `when`(car.detailPageNum).thenReturn("123")
        `when`(car.isActive).thenReturn(true)
        val archived = ArchivedAsset(sha256Hex(byteArrayOf(1)), "front", "image/jpeg", 1)
        val fallback = listOf(CarUploadImage(0, byteArrayOf(2), "jpg"))
        val current = CurrentVehiclePhotoLookup { _, sources -> listOf(AssetVersion(sources.single(), archived.sha256)) }
        val exact = AssetReferenceLookup { versions -> mapOf(versions.single() to archived) }
        val appender = ListAppender<ILoggingEvent>().also { it.start() }
        val logger = LoggerFactory.getLogger(ArchiveFirstCarImageProvider::class.java) as Logger
        logger.addAppender(appender)

        try {
            suspend fun expectFallback(
                reason: String,
                photoOrder: Int? = null,
                lookup: CurrentVehiclePhotoLookup = current,
                references: AssetReferenceLookup = exact,
                reader: AssetObjectReader = AssetObjectReader { byteArrayOf(1) },
            ) {
                appender.list.clear()
                val provider = ArchiveFirstCarImageProvider({ _, _ -> fallback }, lookup, StoredCarImageProvider(references, reader))
                assertSame(fallback, provider.load(car, 1))
                val log = appender.list.single { it.formattedMessage.startsWith("Using source upload photos") }.formattedMessage
                assertTrue("required=1, reason=$reason, listing=123, photoOrder=$photoOrder, elapsedMs=" in log, log)
                assertFalse("12가1234" in log)
            }

            expectFallback("current_version_unavailable", lookup = CurrentVehiclePhotoLookup { _, _ -> null })
            expectFallback("version_mismatch", lookup = CurrentVehiclePhotoLookup { _, _ -> emptyList() })
            expectFallback("reference_missing", 1, references = AssetReferenceLookup { emptyMap() })
            expectFallback("object_missing", 1, reader = AssetObjectReader { null })
            expectFallback(
                "unsupported_content_type",
                1,
                references = AssetReferenceLookup { mapOf(it.single() to archived.copy(contentType = "image/webp")) },
                reader = AssetObjectReader { error("Unsupported files should not be read") },
            )
            expectFallback(
                "timeout",
                reader = AssetObjectReader {
                    delay(6_001)
                    byteArrayOf(1)
                },
            )
            expectFallback("read_error", reader = AssetObjectReader { error("Private object details") })
            assertTrue(appender.list.any { it.formattedMessage == "Cannot use archived upload photos, error=IllegalStateException" })
            assertFalse(appender.list.any { "Private object details" in it.formattedMessage })

            appender.list.clear()
            val cancelled = ArchiveFirstCarImageProvider(
                { _, _ -> error("Cancellation must not use source photos") },
                current,
                StoredCarImageProvider(exact, AssetObjectReader { throw CancellationException("Cancelled") }),
            )
            assertFailsWith<CancellationException> { cancelled.load(car, 1) }
            assertTrue(appender.list.isEmpty())
        } finally {
            logger.detachAppender(appender)
            appender.stop()
        }
    }
}
