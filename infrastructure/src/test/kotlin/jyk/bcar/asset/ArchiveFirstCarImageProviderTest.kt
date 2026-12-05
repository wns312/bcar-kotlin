package jyk.bcar.asset

import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import org.mockito.Mockito.mock
import org.mockito.Mockito.`when`
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertSame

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
}
