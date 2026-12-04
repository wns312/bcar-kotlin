package jyk.bcar.asset

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import java.net.URI
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse

class AssetSyncJobTest {
    private val requests = (1..3).map { id ->
        AssetImageRequest(
            AssetSource("listing-$id", "/images/$id.png", AssetType.VEHICLE_IMAGE, 0),
            URI("https://example.com/listings/$id"),
        )
    }

    @Test
    fun `a rate limit stops the batch before requesting any further image`() = runTest {
        val attempted = mutableListOf<AssetImageRequest>()
        val saved = mutableListOf<AssetReference>()
        val job = AssetSyncJob(
            requests,
            { source, baseUri ->
                attempted.add(AssetImageRequest(source, baseUri))
                if (attempted.size == 2) throw AssetSourceHttpException(429, "60")
                FetchedAssetImage(byteArrayOf(1, 2, 3), "image/png")
            },
            archive(saved),
        )

        val result = job.execute()
        assertFalse(result.success)
        assertEquals("source HTTP 429", result.failure)
        assertEquals(1, result.archived)
        assertEquals(requests.take(2), attempted)
        assertEquals(listOf(requests.first().source), saved.map(AssetReference::source))
    }

    @Test
    fun `cancellation propagates before any archive write`() = runTest {
        val saved = mutableListOf<AssetReference>()
        val job = AssetSyncJob(requests, { _, _ -> throw CancellationException("test") }, archive(saved))

        assertFailsWith<CancellationException> { job.execute() }
        assertEquals(emptyList(), saved)
    }

    private fun archive(saved: MutableList<AssetReference>) = ArchiveAsset(
        { true },
        object : AssetArchiveStorage {
            override suspend fun putIfAbsent(asset: ArchivedAsset, bytes: ByteArray) = Unit
        },
        object : AssetReferenceRepository {
            override suspend fun saveIfAbsent(reference: AssetReference): AssetReference {
                saved.add(reference)
                return reference
            }
        },
    )
}
