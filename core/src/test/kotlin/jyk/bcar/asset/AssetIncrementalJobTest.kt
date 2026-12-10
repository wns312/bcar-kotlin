package jyk.bcar.asset

import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import org.junit.jupiter.api.Test
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AssetIncrementalJobTest {
    @Test
    fun archivesCurrentRequestsAndAcknowledgesSupersededRequestsWithoutFetching() = runTest {
        val vehicle = AssetVehicle("active", "101", listOf("/current.jpg"))
        val previous = AssetVehicle("updated", "102", listOf("/old.jpg"))
        val changed = previous.copy(imageUrls = listOf("/new.jpg"))
        val inactive = AssetVehicle("inactive", "103", listOf("/image.jpg"))
        val queue = RecordingQueue(listOf(vehicle, previous, inactive).map(::requestFor))
        val downloaded = mutableListOf<AssetVehicle>()
        val current = listOf(vehicle, changed).associateBy(AssetVehicle::carNumber)
        val observed = Instant.parse("2026-12-05T11:00:00Z")
        val job = AssetIncrementalJob(queue, current::get, Clock.fixed(observed, ZoneOffset.UTC)) { car, _, observedAt ->
            assertEquals(observed, observedAt)
            downloaded += car
            AssetBackfillResult(true, "archived")
        }

        assertTrue(job.execute(limit = 20).success)
        assertEquals(listOf(vehicle), downloaded)
        assertEquals(listOf("active", "updated", "inactive"), queue.finished)
        assertEquals(emptyList(), queue.deferred)
    }

    @Test
    fun retriesAnIndividualFailureAndStopsOnASourceRateLimit() = runTest {
        val vehicles = (1..4).map { AssetVehicle("plate-$it", "$it", listOf("/image.jpg")) }
        val queue = RecordingQueue(vehicles.map(::requestFor))
        val job = AssetIncrementalJob(queue, vehicles.associateBy(AssetVehicle::carNumber)::get) { car, _, _ ->
            when (car.carNumber) {
                "plate-1" -> withTimeout(1) {
                    delay(10)
                    AssetBackfillResult(true, "archived")
                }
                "plate-2" -> AssetBackfillResult(true, "archived")
                "plate-3" -> AssetBackfillResult(false, "rate limited", 429)
                else -> error("The rate limit should stop additional photo collection")
            }
        }

        assertFalse(job.execute(limit = 20).success)
        assertEquals(listOf("plate-2"), queue.finished)
        assertEquals(listOf("plate-1", "plate-3"), queue.deferred)
    }

    @Test
    fun inspectionRequestsAreSupersededWhenTheReportLinkChanges() = runTest {
        val kind = AssetCollectionKind.INSPECTION_REPORT
        val earlier = AssetVehicle("active", "103", listOf("/same.jpg"), "https://check.example/earlier")
        val current = earlier.copy(inspectionReportUrl = "https://check.example/current")
        val request = requestFor(earlier).copy(fingerprint = checkNotNull(kind.fingerprint(earlier)))
        val queue = RecordingQueue(listOf(request))
        val job = AssetIncrementalJob(queue, { current }, kind = kind) { _, _, _ ->
            error("Do not archive a superseded report request")
        }
        assertTrue(job.execute(limit = 10).success)
        assertEquals(listOf(earlier.carNumber), queue.finished)
    }

    @Test
    fun queueBackfillDrainsMoreThanOnePageAndLeavesFailedVehiclesForRetry() = runTest {
        val vehicles = (1..4).map { AssetVehicle("plate-$it", "$it", listOf("/image.jpg")) }
        val queue = RecordingQueue(vehicles.map(::requestFor))
        val now = Instant.parse("2026-12-05T11:00:00Z")
        val job = AssetIncrementalJob(
            queue,
            vehicles.associateBy(AssetVehicle::carNumber)::get,
            Clock.fixed(now, ZoneOffset.UTC),
        ) { car, _, _ ->
            AssetBackfillResult(car.carNumber != "plate-2", "test")
        }

        assertTrue(job.execute(limit = 2, stopAfter = now.plusSeconds(90)).success)
        assertEquals(listOf("plate-1", "plate-3", "plate-4"), queue.finished)
        assertEquals(listOf("plate-2"), queue.deferred)
    }

    @Test
    fun queueBackfillStopsWhenTheSharedSourceBlocksRequests() = runTest {
        val vehicle = AssetVehicle("plate", "1", listOf("/image.jpg"))
        val queue = RecordingQueue(listOf(requestFor(vehicle)))
        val now = Instant.parse("2026-12-05T11:00:00Z")
        val job = AssetIncrementalJob(queue, { vehicle }, Clock.fixed(now, ZoneOffset.UTC)) { _, _, _ ->
            AssetBackfillResult(false, "source blocked", 403)
        }

        assertFalse(job.execute(limit = 2, stopAfter = now.plusSeconds(90)).success)
        assertEquals(listOf(vehicle.carNumber), queue.deferred)
    }

    @Test
    fun mirrorRequestsUseTheirOwnListingAndRequireUnchangedActiveLinks() = runTest {
        val current = AssetVehicle("12가1234", "100", listOf("/primary.jpg"), "https://check.example/current")
        val mirror = AssetVehicle("12가1234", "200", listOf("/mirror.jpg"), sourceKey = "carmodoo:gyeonggicar")
        val changed = current.copy(carNumber = "34나5678")
        val staleMirror = mirror.copy(carNumber = changed.carNumber)
        val activeDetail = current.copy(detailSourceKey = "carmodoo:jym")
        assertEquals("thebestcar", requestFor(current).collectionSourceKey())
        assertEquals("carmodoo:jym", requestFor(current).collectionSourceKey(activeDetail))
        assertEquals("carmodoo:gyeonggicar", requestFor(current).copy(sourceVehicle = mirror).collectionSourceKey(activeDetail))
        assertEquals("carmodoo:gyeonggicar", requestFor(current).copy(queuedSourceKey = mirror.sourceKey).collectionSourceKey(activeDetail))
        val queue = RecordingQueue(
            listOf(
                requestFor(current).copy(fingerprint = current.assetLinkFingerprint(), sourceVehicle = mirror),
                requestFor(changed).copy(fingerprint = changed.assetLinkFingerprint(), sourceVehicle = staleMirror),
            ),
        )
        val active = listOf(current, changed.copy(inspectionReportUrl = "https://check.example/new")).associateBy(AssetVehicle::carNumber)
        val collected = mutableListOf<String>()
        val job = AssetIncrementalJob(queue, active::get) { source, primary, _ ->
            assertEquals(current, primary)
            collected += source.listingId
            AssetBackfillResult(true, "archived")
        }
        assertTrue(job.execute(limit = 2).success)
        assertEquals(listOf("carmodoo:gyeonggicar:200"), collected)
        assertEquals(listOf(current.carNumber, changed.carNumber), queue.finished)
    }

    private fun requestFor(vehicle: AssetVehicle) = AssetCollectionRequest(
        vehicle.carNumber,
        vehicle.listingId,
        vehicle.photoListHash(),
        "generation",
    )

    private class RecordingQueue(
        private val requests: List<AssetCollectionRequest>,
    ) : AssetCollectionQueue {
        val finished = mutableListOf<String>()
        val deferred = mutableListOf<String>()

        override suspend fun ready(limit: Int) =
            requests.filterNot { it.carNumber in finished || it.carNumber in deferred }.take(limit)

        override suspend fun claim(request: AssetCollectionRequest) = AssetCollectionLease(request, "owner")

        override suspend fun acknowledge(lease: AssetCollectionLease) {
            finished += lease.request.carNumber
        }

        override suspend fun defer(lease: AssetCollectionLease) {
            deferred += lease.request.carNumber
        }
    }
}
