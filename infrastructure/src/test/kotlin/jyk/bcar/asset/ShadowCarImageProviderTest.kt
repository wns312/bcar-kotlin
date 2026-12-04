package jyk.bcar.asset

import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import org.mockito.Mockito.mock
import org.mockito.Mockito.`when`
import kotlin.test.assertEquals
import kotlin.test.assertSame

class ShadowCarImageProviderTest {
    @Test
    fun usesCurrentBytesAtTheOriginalPhotoPositionsEvenWhenTheArchiveIsUnavailable() = runTest {
        val urls = listOf("https://source.test/one.jpg", "https://source.test/missing.jpg", "https://source.test/three.jpg")
        val detail = mock(CarDetail::class.java)
        `when`(detail.images).thenReturn(urls)
        val car = mock(Car::class.java)
        `when`(car.detail).thenReturn(detail)
        `when`(car.carNumber).thenReturn("12가1234")
        `when`(car.detailPageNum).thenReturn("123")

        val images = listOf(CarUploadImage(0, byteArrayOf(1), "jpg"), CarUploadImage(2, byteArrayOf(3), "jpg"))
        var sourceRequests = 0
        var requested: List<AssetVersion>? = null
        val shadow = ShadowCarImageProvider(
            { _, limit ->
                assertEquals(16, limit)
                sourceRequests++
                images
            },
            StoredCarImageProvider(
                { versions ->
                    requested = versions
                    error("Simulated archive lookup failure")
                },
                { error("Should not read files when the lookup failed") },
            ),
        )

        assertSame(images, shadow.load(car, 16))
        assertEquals(1, sourceRequests)
        val sources = checkNotNull(requested)
        assertEquals(listOf(0, 2), sources.map { it.source.order })
        assertEquals(listOf(urls[0], urls[2]), sources.map { it.source.sourceUrl })
        assertEquals(listOf(sha256Hex(byteArrayOf(1)), sha256Hex(byteArrayOf(3))), sources.map { it.sha256 })
        assertEquals(setOf("thebestcar:123"), sources.map { it.source.listingId }.toSet())
        assertEquals(setOf("12가1234"), sources.map { it.source.carNumber }.toSet())
    }
}
