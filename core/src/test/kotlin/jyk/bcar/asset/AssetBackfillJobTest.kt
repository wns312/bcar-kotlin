package jyk.bcar.asset

import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import java.net.URI
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AssetBackfillJobTest {
    private val rows = listOf(
        AssetBackfillRow("a", AssetVehicle("a", "100", listOf("/a.jpg"))),
        AssetBackfillRow("b", AssetVehicle("b", "101", listOf("/b-1.jpg", "/b-2.jpg"))),
        AssetBackfillRow("c", AssetVehicle("c", "102", listOf("/c.jpg"))),
    )
    private val baseUri = URI("https://source.example/")
    private val stored = mutableMapOf<AssetSource, AssetReference>()
    private val archive = ArchiveAsset(
        { true },
        object : AssetArchiveStorage {
            override suspend fun putIfAbsent(asset: ArchivedAsset, bytes: ByteArray) = Unit
        },
        object : AssetReferenceRepository {
            override suspend fun saveIfAbsent(reference: AssetReference): AssetReference =
                stored.getOrPut(reference.source) { reference }
        },
    )

    @Test
    fun reusesVerifiedPhotosAndFetchesOnlyUnarchivedSlots() = runTest {
        val requested = mutableListOf<String>()
        val observations = mutableListOf<CurrentVehiclePhotos>()
        val saved = ArchivedAsset("saved-hash", "saved-key", "image/jpeg", 3)
        val job = AssetBackfillJob(
            { source, _ ->
                requested += source.sourceUrl
                FetchedAssetImage(byteArrayOf(1, 2, 3), "image/jpeg")
            },
            archive,
            { it.imageRequests(baseUri) },
            { observations += it },
            reusablePhotos = { _, sources -> mapOf(sources.first() to saved) },
        )

        val result = job.execute(AssetBackfillPage(rows.take(2), hasMore = false)) { _, _ -> }

        assertTrue(result.success)
        assertContains(result.message, "2 reused photos")
        assertEquals(2, result.reusedAssets)
        assertEquals(1, result.archivedAssets)
        assertEquals(listOf("/b-2.jpg"), requested)
        assertEquals("b", observations.single().carNumber)
        assertEquals("saved-hash", observations.single().versionsByOrder[0])
        assertEquals(
            stored.values
                .single()
                .asset.sha256,
            observations.single().versionsByOrder[1],
        )
    }

    @Test
    fun overlapsPhotoDownloadsAndPreservesOriginalPositions() = runTest {
        val vehicle = AssetVehicle("a", "100", listOf("/0.jpg", "/1.jpg", "/2.jpg", "/3.jpg"))
        val completed = mutableListOf<Int>()
        val observations = mutableListOf<CurrentVehiclePhotos>()
        var active = 0
        var maxActive = 0
        val job = AssetBackfillJob(
            { source, _ ->
                active++
                maxActive = maxOf(active, maxActive)
                delay(100L - 10L * source.order)
                active--
                completed += source.order
                FetchedAssetImage(byteArrayOf(source.order.toByte()), "image/jpeg")
            },
            archive,
            { it.imageRequests(baseUri) },
            { observations += it },
            downloadConcurrency = 3,
        )

        assertTrue(job.execute(AssetBackfillPage(listOf(AssetBackfillRow("a", vehicle)), false)) { _, _ -> }.success)
        assertEquals(3, maxActive)
        assertEquals(listOf(2, 1, 0, 3), completed)
        assertEquals(
            (0..3).associateWith { sha256Hex(byteArrayOf(it.toByte())) },
            observations.single().versionsByOrder,
        )
    }

    @Test
    fun rateLimitCancelsOtherDownloadsAndKeepsTheVehiclePending() = runTest {
        val vehicle = AssetVehicle("a", "100", listOf("/0.jpg", "/1.jpg", "/2.jpg", "/3.jpg"))
        val started = mutableListOf<Int>()
        val checkpoints = mutableListOf<Pair<String?, Boolean>>()
        val job = AssetBackfillJob(
            { source, _ ->
                started += source.order
                if (source.order == 0) {
                    delay(10)
                    throw AssetSourceHttpException(429, "60")
                }
                delay(100)
                FetchedAssetImage(byteArrayOf(1), "image/jpeg")
            },
            archive,
            { it.imageRequests(baseUri) },
            downloadConcurrency = 3,
        )

        val result = job.execute(AssetBackfillPage(listOf(AssetBackfillRow("a", vehicle)), false)) { key, complete ->
            checkpoints += key to complete
        }

        assertEquals(429, result.sourceStatus)
        assertEquals(listOf(0, 1, 2), started)
        assertTrue(checkpoints.isEmpty())
        assertTrue(stored.isEmpty())
    }

    @Test
    fun resumesAtTheIncompleteVehicleAndDoesNotSaveItsCompletedImageTwice() = runTest {
        val attempts = mutableListOf<String>()
        val checkpoints = mutableListOf<Pair<String?, Boolean>>()
        val observations = mutableListOf<CurrentVehiclePhotos>()
        var rateLimited = true
        val job = AssetBackfillJob(
            { source, _ ->
                attempts.add(source.sourceUrl)
                if (rateLimited && source.sourceUrl == "/b-2.jpg") throw AssetSourceHttpException(429, "60")
                FetchedAssetImage(byteArrayOf(1, 2, 3), "image/jpeg")
            },
            archive,
            { it.imageRequests(baseUri) },
            { observations.add(it) },
        )

        val first = job.execute(AssetBackfillPage(rows, hasMore = false)) { key, done -> checkpoints.add(key to done) }
        assertFalse(first.success)
        assertEquals(listOf("/a.jpg", "/b-1.jpg", "/b-2.jpg"), attempts)
        assertEquals(listOf<Pair<String?, Boolean>>("a" to false), checkpoints)
        assertEquals(listOf("a"), observations.map(CurrentVehiclePhotos::carNumber))
        val previous = stored.values.single { it.source.sourceUrl == "/b-1.jpg" }

        rateLimited = false
        val remaining = rows.dropWhile { it.carNumber != checkpoints.single().first }.drop(1)
        val retry = job.execute(AssetBackfillPage(remaining, hasMore = false)) { key, done -> checkpoints.add(key to done) }
        assertTrue(retry.success)
        assertEquals(listOf("/b-1.jpg", "/b-2.jpg", "/c.jpg"), attempts.drop(3))
        assertEquals(listOf("a" to false, "b" to false, "c" to false, null to true), checkpoints)
        assertEquals(previous, stored.getValue(previous.source))
        assertEquals(listOf("a", "b", "c"), observations.map(CurrentVehiclePhotos::carNumber))
        assertEquals(setOf(0, 1), observations[1].versionsByOrder.keys)
        assertEquals(4, stored.size)
    }

    @Test
    fun reportsMissingAndExcludedPhotosAndLeavesTheNextPagePending() = runTest {
        val checkpoints = mutableListOf<Pair<String?, Boolean>>()
        val job = AssetBackfillJob(
            { _, _ -> throw AssetSourceHttpException(404, null) },
            archive,
            { it.imageRequests(baseUri).take(1) },
        )

        val result = job.execute(AssetBackfillPage(listOf(rows[1]), hasMore = true)) { key, done -> checkpoints.add(key to done) }
        assertTrue(result.success)
        assertContains(checkNotNull(result.message), "1 missing at source, 1 URLs outside the allowlist")
        assertEquals(listOf<Pair<String?, Boolean>>("b" to false), checkpoints)
        assertTrue(stored.isEmpty())
    }

    @Test
    fun skipsEmptyImagesAndNonPhotoPagesAndContinuesWithValidPhotos() = runTest {
        val checkpoints = mutableListOf<Pair<String?, Boolean>>()
        val observations = mutableListOf<CurrentVehiclePhotos>()
        val job = AssetBackfillJob(
            { source, _ ->
                if (source.sourceUrl == "/b-1.jpg") throw AssetSourceEmptyBodyException()
                if (source.sourceUrl == "/c.jpg") throw AssetSourceNonPhotoPageException()
                FetchedAssetImage(byteArrayOf(1, 2, 3), "image/jpeg")
            },
            archive,
            { it.imageRequests(baseUri) },
            { observations.add(it) },
        )

        val result = job.execute(AssetBackfillPage(rows, hasMore = false)) { key, done -> checkpoints.add(key to done) }

        assertTrue(result.success)
        assertContains(result.message, "1 empty at source")
        assertEquals(1, result.invalidPhotoAssets)
        assertEquals(listOf("a" to false, "b" to false, "c" to false, null to true), checkpoints)
        assertEquals(setOf("/a.jpg", "/b-2.jpg"), stored.keys.map(AssetSource::sourceUrl).toSet())
        assertEquals(setOf(1), observations[1].versionsByOrder.keys)
    }

    @Test
    fun refreshesActiveVehiclesBeforeFetchingAndAdvancesPastDeactivatedRows() = runTest {
        val checkpoints = mutableListOf<Pair<String?, Boolean>>()
        val requests = mutableListOf<String>()
        val job = AssetBackfillJob(
            { source, _ ->
                requests.add(source.sourceUrl)
                FetchedAssetImage(byteArrayOf(1, 2, 3), "image/jpeg")
            },
            archive,
            { it.imageRequests(baseUri) },
            refreshVehicle = { vehicle ->
                when (vehicle.carNumber) {
                    "a" -> null
                    "b" -> vehicle.copy(detailPageNum = "901", imageUrls = listOf("/updated.jpg"))
                    else -> vehicle
                }
            },
        )

        val result = job.execute(AssetBackfillPage(rows, hasMore = false)) { key, done -> checkpoints.add(key to done) }

        assertTrue(result.success)
        assertEquals(listOf("a" to false, "b" to false, "c" to false, null to true), checkpoints)
        assertEquals(listOf("/updated.jpg", "/c.jpg"), requests)
        assertEquals(setOf("/updated.jpg", "/c.jpg"), stored.keys.map(AssetSource::sourceUrl).toSet())
        assertEquals("thebestcar:901", stored.keys.single { it.carNumber == "b" }.listingId)
    }

    @Test
    fun finishesAnIndependentShardUsingTheCursorFromEachPage() = runTest {
        val checkpoints = mutableListOf<Pair<String?, Boolean>>()
        val job = AssetBackfillJob(
            { _, _ -> FetchedAssetImage(byteArrayOf(1, 2, 3), "image/jpeg") },
            archive,
            { it.imageRequests(baseUri) },
        )
        val result = job.executePages(
            readPage = {
                when (checkpoints.lastOrNull()?.first) {
                    null -> AssetBackfillPage(rows.take(2), hasMore = true)
                    "b" -> AssetBackfillPage(rows.drop(2), hasMore = false)
                    else -> error("Unexpected page cursor")
                }
            },
            advance = { cursor, done -> checkpoints.add(cursor to done) },
        )
        assertTrue(result.success)
        assertEquals(listOf("a" to false, "b" to false, "c" to false, null to true), checkpoints)
        assertEquals(4, stored.size)
    }
}
