package jyk.bcar.asset

import jyk.bcar.automation.job.result.JobResult
import kotlinx.coroutines.CancellationException
import java.time.Clock

data class AssetBackfillRow(
    val carNumber: String,
    val vehicle: AssetVehicle?,
)

data class AssetBackfillPage(
    val rows: List<AssetBackfillRow>,
    val hasMore: Boolean,
)

data class AssetBackfillResult(
    override val success: Boolean,
    override val message: String,
    val sourceStatus: Int? = null,
) : JobResult

/** Advances the checkpoint only after processing a vehicle's entire set of photos. */
class AssetBackfillJob(
    private val fetcher: AssetImageFetcher,
    private val archive: ArchiveAsset,
    private val requestsFor: (AssetVehicle) -> List<AssetImageRequest>,
    private val currentPhotos: CurrentVehiclePhotoWriter? = null,
    private val clock: Clock = Clock.systemUTC(),
    private val refreshVehicle: suspend (AssetVehicle) -> AssetVehicle? = { it },
    private val reusablePhotos: suspend (AssetVehicle, List<AssetSource>) -> Map<AssetSource, ArchivedAsset> = { _, _ -> emptyMap() },
    private val saveReusedObservation: Boolean = false,
) {
    suspend fun execute(
        page: AssetBackfillPage,
        advance: suspend (carNumber: String?, complete: Boolean) -> Unit,
    ): AssetBackfillResult = executePages({ page }, advance, singlePage = true)

    suspend fun executePages(
        readPage: suspend () -> AssetBackfillPage,
        advance: suspend (carNumber: String?, complete: Boolean) -> Unit,
        singlePage: Boolean = false,
    ): AssetBackfillResult {
        val counts = AssetBackfillCounts()
        do {
            val page = readPage()
            check(!page.hasMore || page.rows.isNotEmpty()) { "Backfill page cannot advance its checkpoint" }
            val failure = collectPage(page, counts, advance)
            if (failure != null) return failure
            if (!page.hasMore) {
                advance(null, true)
                return counts.result("scan complete")
            }
        } while (!singlePage)
        return counts.result("run again with the same ID to continue")
    }

    private suspend fun collectPage(
        page: AssetBackfillPage,
        counts: AssetBackfillCounts,
        advance: suspend (String?, Boolean) -> Unit,
    ): AssetBackfillResult? {
        for (row in page.rows) {
            val vehicle = row.vehicle?.let { refreshVehicle(it) }
            if (vehicle != null) {
                val observedAt = clock.instant()
                val archived = mutableListOf<AssetReference>()
                val requests = requestsFor(vehicle)
                counts.excluded += vehicle.imageUrls.count(String::isNotBlank) - requests.size
                val known = try {
                    reusablePhotos(vehicle, requests.map(AssetImageRequest::source))
                } catch (ex: CancellationException) {
                    throw ex
                } catch (ex: Exception) {
                    return counts.result("paused on ${ex.javaClass.simpleName}", success = false)
                }
                for (request in requests) {
                    val saved = known[request.source]
                    if (saved != null) {
                        archived += AssetReference(request.source, saved, observedAt)
                        counts.reused++
                        continue
                    }
                    try {
                        val image = fetcher.fetch(request.source, request.baseUri)
                        archived.add(archive.execute(request.source, image.bytes, image.contentType, image.fetchedUrl))
                        counts.archived++
                        counts.archivedBytes += image.bytes.size
                    } catch (ex: CancellationException) {
                        throw ex
                    } catch (_: AssetSourceEmptyBodyException) {
                        counts.empty++
                    } catch (ex: AssetSourceHttpException) {
                        if (ex.status != 404 && ex.status != 410) {
                            return counts.result("paused on source HTTP ${ex.status}", success = false, sourceStatus = ex.status)
                        }
                        counts.missing++
                    } catch (ex: Exception) {
                        return counts.result("paused on ${ex.javaClass.simpleName}", success = false)
                    }
                }
                if (saveReusedObservation || known.isEmpty() || archived.size > known.size) {
                    currentPhotos?.saveCurrent(vehicle.observedPhotos(observedAt, archived))
                }
            }
            advance(row.carNumber, false)
            counts.vehicles++
        }
        return null
    }
}

private class AssetBackfillCounts {
    var vehicles = 0
    var archived = 0
    var archivedBytes = 0L
    var excluded = 0
    var missing = 0
    var empty = 0
    var reused = 0

    fun result(state: String, success: Boolean = true, sourceStatus: Int? = null): AssetBackfillResult {
        val emptyResponses = if (empty > 0) "$empty empty at source, " else ""
        val reusedPhotos = if (reused > 0) "$reused reused photos, " else ""
        return AssetBackfillResult(
            success = success,
            message = "backfill: scanned $vehicles rows, archived $archived images ($archivedBytes bytes), " +
                "$missing missing at source, $excluded URLs outside the allowlist, $emptyResponses$reusedPhotos$state",
            sourceStatus = sourceStatus,
        )
    }
}
