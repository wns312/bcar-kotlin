package jyk.bcar.asset

import jyk.bcar.automation.job.AutomationJob
import jyk.bcar.automation.job.result.JobResult
import kotlinx.coroutines.CancellationException
import java.net.URI
import java.time.Clock
import java.time.Instant

data class AssetImageRequest(
    val source: AssetSource,
    val baseUri: URI,
)

data class FetchedAssetImage(
    val bytes: ByteArray,
    val contentType: String,
    val fetchedUrl: String? = null,
)

fun interface AssetImageFetcher {
    suspend fun fetch(source: AssetSource, baseUri: URI): FetchedAssetImage
}

open class AssetSourceHttpException(
    val status: Int,
    val retryAfter: String?,
) : IllegalStateException("Asset source returned HTTP $status")

/** A permit was refused before sending a request. Keep existing asset workers' pause handling. */
class AssetSourcePausedException(
    status: Int,
) : AssetSourceHttpException(status, null) {
    override val message: String get() = "Asset request gate paused status=$status"
}

class AssetSourceEmptyBodyException : IllegalStateException("Asset source returned an empty image")

class AssetSourceNonPhotoPageException : IllegalArgumentException("The photo origin returned a non-photo response")

data class AssetSyncResult(
    val archived: Int,
    val requested: Int,
    val failure: String? = null,
) : JobResult {
    override val success: Boolean get() = failure == null
    override val message: String get() = "archived $archived/$requested images" + (failure?.let { ", $it" } ?: "")
}

/** Processes an explicit batch sequentially. A failed batch can be submitted again using the same inputs. */
class AssetSyncJob(
    private val requests: List<AssetImageRequest>,
    private val fetcher: AssetImageFetcher,
    private val archive: ArchiveAsset,
    private val completed: (suspend (Instant, List<AssetReference>) -> Unit)? = null,
    private val clock: Clock = Clock.systemUTC(),
) : AutomationJob<AssetSyncResult> {
    override val name = "asset-sync"

    init {
        require(requests.isNotEmpty())
    }

    override suspend fun execute(): AssetSyncResult {
        val observedAt = clock.instant()
        val archived = mutableListOf<AssetReference>()
        for ((index, request) in requests.withIndex()) {
            try {
                val image = fetcher.fetch(request.source, request.baseUri)
                archived.add(archive.execute(request.source, image.bytes, image.contentType, image.fetchedUrl))
            } catch (ex: CancellationException) {
                throw ex
            } catch (ex: AssetSourceHttpException) {
                return AssetSyncResult(index, requests.size, "source HTTP ${ex.status}")
            } catch (ex: Exception) {
                // Source URLs may contain credentials. Job logs only identify the failure by type and position.
                return AssetSyncResult(index, requests.size, ex.javaClass.simpleName)
            }
        }
        completed?.invoke(observedAt, archived)
        return AssetSyncResult(requests.size, requests.size)
    }
}
