package jyk.bcar.asset

import jyk.bcar.automation.job.result.JobResult
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.slf4j.LoggerFactory
import java.time.Clock
import java.time.Instant

data class AssetPhotoRequest(
    val carNumber: String,
    val listingId: String,
    val photoListHash: String,
    val generation: String,
)

data class AssetPhotoLease(
    val request: AssetPhotoRequest,
    val owner: String,
)

interface AssetPhotoQueue {
    suspend fun ready(limit: Int): List<AssetPhotoRequest>

    suspend fun claim(request: AssetPhotoRequest): AssetPhotoLease?

    suspend fun acknowledge(lease: AssetPhotoLease)

    suspend fun defer(lease: AssetPhotoLease)
}

class AssetIncrementalJob(
    private val queue: AssetPhotoQueue,
    private val readActiveVehicle: suspend (String) -> AssetVehicle?,
    private val clock: Clock = Clock.systemUTC(),
    private val archiveVehicle: suspend (AssetVehicle, Instant) -> AssetBackfillResult,
) {
    private val logger = LoggerFactory.getLogger(javaClass)

    suspend fun execute(limit: Int): JobResult {
        var archived = 0
        var replaced = 0
        var deferred = 0
        var pausedStatus: Int? = null

        for (request in queue.ready(limit)) {
            val lease = queue.claim(request) ?: continue
            val observedAt = clock.instant()
            val vehicle = readActiveVehicle(request.carNumber)
            if (vehicle == null || vehicle.listingId != request.listingId || vehicle.photoListHash() != request.photoListHash) {
                queue.acknowledge(lease)
                replaced++
                continue
            }

            val result = try {
                archiveVehicle(vehicle, observedAt)
            } catch (_: TimeoutCancellationException) {
                currentCoroutineContext().ensureActive()
                AssetBackfillResult(false, "photo collection timed out")
            }
            if (result.success) {
                queue.acknowledge(lease)
                archived++
            } else {
                queue.defer(lease)
                deferred++
            }
            logger.info("Vehicle {} photo collection. {}", request.carNumber, result.message)

            if (result.sourceStatus == 403 || result.sourceStatus == 429) {
                pausedStatus = result.sourceStatus
                break
            }
        }

        val paused = pausedStatus?.let { ", paused on source HTTP $it" }.orEmpty()
        return object : JobResult {
            override val success = deferred == 0
            override val message = "incremental photo collection: $archived processed, $replaced superseded, $deferred deferred$paused"
        }
    }
}
