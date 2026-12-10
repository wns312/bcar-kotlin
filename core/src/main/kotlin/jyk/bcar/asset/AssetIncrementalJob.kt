package jyk.bcar.asset

import jyk.bcar.automation.job.result.JobResult
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.slf4j.LoggerFactory
import java.time.Clock
import java.time.Instant

data class AssetCollectionRequest(
    val carNumber: String,
    val listingId: String,
    val fingerprint: String,
    val generation: String,
    val sourceVehicle: AssetVehicle? = null,
    val queuedSourceKey: String? = null,
) {
    fun collectionSourceKey(activeVehicle: AssetVehicle? = null): String =
        queuedSourceKey ?: sourceVehicle?.sourceKey ?: activeVehicle?.collectionSourceKey
            ?: listingId.substringBeforeLast(':', missingDelimiterValue = "thebestcar")
}

data class AssetCollectionLease(
    val request: AssetCollectionRequest,
    val owner: String,
)

interface AssetCollectionQueue {
    suspend fun ready(limit: Int): List<AssetCollectionRequest>

    suspend fun claim(request: AssetCollectionRequest): AssetCollectionLease?

    suspend fun acknowledge(lease: AssetCollectionLease)

    suspend fun defer(lease: AssetCollectionLease)
}

enum class AssetCollectionKind(
    val logName: String,
) {
    PHOTOS("photo"),
    INSPECTION_REPORT("inspection report"),
    ;

    fun fingerprint(vehicle: AssetVehicle): String? = when (this) {
        PHOTOS -> vehicle.photoListHash()
        INSPECTION_REPORT ->
            vehicle
                .inspectionSource()
                ?.sourceUrl
                ?.encodeToByteArray()
                ?.let(::sha256Hex)
    }
}

class AssetIncrementalJob(
    private val queue: AssetCollectionQueue,
    private val readActiveVehicle: suspend (String) -> AssetVehicle?,
    private val clock: Clock = Clock.systemUTC(),
    private val kind: AssetCollectionKind = AssetCollectionKind.PHOTOS,
    private val archiveVehicle: suspend (source: AssetVehicle, active: AssetVehicle, observedAt: Instant) -> AssetBackfillResult,
) {
    private val logger = LoggerFactory.getLogger(javaClass)

    suspend fun execute(limit: Int, stopAfter: Instant? = null): JobResult {
        var archived = 0
        var replaced = 0
        var deferred = 0
        var pausedStatus: Int? = null
        val stage = if (stopAfter == null) AssetCollectionStage.INCREMENTAL else AssetCollectionStage.BACKFILL

        do {
            var claimed = false
            for (request in queue.ready(limit)) {
                if (stopAfter != null && !clock.instant().isBefore(stopAfter)) break
                val lease = queue.claim(request) ?: continue
                claimed = true
                val observedAt = clock.instant()
                val vehicle = readActiveVehicle(request.carNumber)
                val fingerprint = vehicle?.let {
                    if (request.sourceVehicle == null) kind.fingerprint(it) else it.assetLinkFingerprint()
                }
                if (vehicle == null || vehicle.listingId != request.listingId || fingerprint != request.fingerprint) {
                    queue.acknowledge(lease)
                    replaced++
                    logAssetCollection(request.collectionSourceKey(), kind, stage, AssetCollectionOutcome.SUPERSEDED)
                    continue
                }

                val result = try {
                    archiveVehicle(request.sourceVehicle ?: vehicle, vehicle, observedAt)
                } catch (_: TimeoutCancellationException) {
                    currentCoroutineContext().ensureActive()
                    AssetBackfillResult(false, "${kind.logName} collection timed out")
                }
                if (result.success) {
                    queue.acknowledge(lease)
                    archived++
                } else {
                    queue.defer(lease)
                    deferred++
                }
                val outcome = if (result.success) AssetCollectionOutcome.PROCESSED else AssetCollectionOutcome.DEFERRED
                logAssetCollection(request.collectionSourceKey(vehicle), kind, stage, outcome, result)
                logger.info("Vehicle {} {} collection. {}", request.carNumber, kind.logName, result.message)

                if (result.sourceStatus == 403 || result.sourceStatus == 429) {
                    pausedStatus = result.sourceStatus
                    break
                }
            }
        } while (stopAfter != null && claimed && pausedStatus == null && clock.instant().isBefore(stopAfter))

        val paused = pausedStatus?.let { ", paused on source HTTP $it" }.orEmpty()
        return object : JobResult {
            // Backfill workers leave deferred rows for the state machine to pick up after retryAfter.
            override val success = deferred == 0 || (stopAfter != null && pausedStatus == null)
            override val message = "incremental ${kind.logName} collection: " +
                "$archived processed, $replaced superseded, $deferred deferred$paused"
        }
    }
}
