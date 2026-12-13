package jyk.bcar.asset

import jyk.bcar.automation.job.result.JobResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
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
    val archivedAssets: Int = 0,
    val reusedAssets: Int = 0,
    val originalOnlyAssets: Int = 0,
    val invalidPhotoAssets: Int = 0,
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
    private val downloadConcurrency: Int = 1,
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
                for (group in requests.chunked(downloadConcurrency)) {
                    try {
                        val fetched = coroutineScope {
                            group
                                .map { request ->
                                    async {
                                        val saved = known[request.source]
                                        if (saved == null) fetchPhoto(request) else Photo.Reused(saved)
                                    }
                                }.awaitAll()
                        }
                        for ((request, photo) in group.zip(fetched)) {
                            when (photo) {
                                is Photo.Fresh -> {
                                    val image = photo.image
                                    archived += archive.execute(request.source, image.bytes, image.contentType, image.fetchedUrl)
                                    counts.archived++
                                    counts.archivedBytes += image.bytes.size
                                }
                                is Photo.Reused -> {
                                    archived += AssetReference(request.source, photo.asset, observedAt)
                                    counts.reused++
                                }
                                Photo.Empty -> counts.empty++
                                Photo.Missing -> counts.missing++
                                Photo.NonPhotoPage -> counts.invalidPhotoPages++
                            }
                        }
                    } catch (ex: CancellationException) {
                        throw ex
                    } catch (ex: AssetSourceHttpException) {
                        return counts.result("paused on source HTTP ${ex.status}", success = false, sourceStatus = ex.status)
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

    private suspend fun fetchPhoto(request: AssetImageRequest): Photo = try {
        Photo.Fresh(fetcher.fetch(request.source, request.baseUri))
    } catch (_: AssetSourceEmptyBodyException) {
        Photo.Empty
    } catch (_: AssetSourceNonPhotoPageException) {
        Photo.NonPhotoPage
    } catch (ex: AssetSourceHttpException) {
        if (ex.status !in setOf(404, 410)) throw ex
        Photo.Missing
    }

    private sealed interface Photo {
        data class Fresh(
            val image: FetchedAssetImage,
        ) : Photo

        data class Reused(
            val asset: ArchivedAsset,
        ) : Photo

        data object Empty : Photo

        data object Missing : Photo

        data object NonPhotoPage : Photo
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
    var invalidPhotoPages = 0

    fun result(state: String, success: Boolean = true, sourceStatus: Int? = null): AssetBackfillResult {
        val emptyResponses = if (empty > 0) "$empty empty at source, " else ""
        val reusedPhotos = if (reused > 0) "$reused reused photos, " else ""
        val invalidPhotos = if (invalidPhotoPages > 0) "$invalidPhotoPages non-photo responses at photo URLs, " else ""
        return AssetBackfillResult(
            success = success,
            message = "backfill: scanned $vehicles rows, archived $archived images ($archivedBytes bytes), " +
                "$missing missing at source, $excluded URLs outside the allowlist, $emptyResponses$invalidPhotos$reusedPhotos$state",
            sourceStatus = sourceStatus,
            archivedAssets = archived,
            reusedAssets = reused,
            invalidPhotoAssets = invalidPhotoPages,
        )
    }
}
