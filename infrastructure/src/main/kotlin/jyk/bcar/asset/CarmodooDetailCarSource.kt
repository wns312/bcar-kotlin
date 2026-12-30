package jyk.bcar.asset

import jyk.bcar.automation.job.act.sources.detail.DetailExtractor
import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail
import jyk.bcar.port.DetailCarSource
import jyk.bcar.port.DetailFailureOrigin
import jyk.bcar.port.DetailFallbackPaused
import jyk.bcar.port.DetailHttpFailure
import jyk.bcar.port.DetailSourceUnavailable
import jyk.bcar.repository.DynamoDbCarRepository
import jyk.bcar.source.HttpDetailCarSource
import org.slf4j.LoggerFactory

internal fun AssetSourceHttpException.asDetailFailure(sourceKey: String) = DetailHttpFailure(
    sourceKey,
    status,
    if (this is AssetSourcePausedException) DetailFailureOrigin.GATE else DetailFailureOrigin.HTTP,
    !retryAfter.isNullOrBlank(),
    this,
)

class CarmodooDetailCarSource internal constructor(
    private val mirror: suspend (Car) -> CarDetail?,
    private val primary: DetailCarSource,
    private val diagnostics: MirrorDiagnostics? = null,
) : DetailCarSource {
    // One instance per shard run. Never retry or change sites after a source pause.
    private var pausedFallback: DetailFallbackPaused? = null

    override fun drainDiagnostics(): String? = diagnostics?.drain()

    override suspend fun collect(car: Car): CarDetail {
        mirror(car)?.let { return it }
        pausedFallback?.let { throw it }
        diagnostics?.let { it.fallbackAttempts++ }
        return try {
            primary.collect(car).also { diagnostics?.let { it.fallbackFound++ } }
        } catch (e: DetailSourceUnavailable) {
            val failure = e as? DetailHttpFailure
                ?: (e.cause as? AssetSourceHttpException)?.asDetailFailure("thebestcar")
                ?: throw e
            if (!failure.paused) throw e
            val paused = DetailFallbackPaused(failure.status, failure)
            pausedFallback = paused
            logger.warn(
                "thebestcar fallback paused origin={} status={} retryAfterPresent={} phase={}",
                failure.origin,
                failure.status,
                failure.retryAfterPresent,
                if (car.detail == null) "NEW" else "REFRESH",
            )
            throw paused
        }
    }

    companion object {
        private val logger = LoggerFactory.getLogger(CarmodooDetailCarSource::class.java)

        // Keep shard ownership stable across jobs and retries.
        private val sites = listOf(
            CarmodooAssetSite.NO1_KCAR,
            CarmodooAssetSite.JYM,
            CarmodooAssetSite.POCARI,
            CarmodooAssetSite.INSAENG,
            CarmodooAssetSite.GOJUNYONG,
            CarmodooAssetSite.EUTTEUM,
            CarmodooAssetSite.HANGISA,
        )

        // The five dealer-specific sites can serve their own links while rejecting the
        // inventory's m_no with an HTTP 200 notice. Keep the legacy width for in-flight jobs.
        private val sharedInventory = listOf(CarmodooAssetSite.NO1_KCAR, CarmodooAssetSite.JYM)

        private fun sources(shards: Int) = when (shards) {
            sharedInventory.size -> sharedInventory
            sites.size -> sites
            else -> emptyList()
        }

        fun supportsGatedRefresh(shards: Int): Boolean = sources(shards).isNotEmpty()

        internal fun siteForShard(shard: Int, shards: Int): CarmodooAssetSite? = sources(shards).getOrNull(shard)

        fun forShard(shard: Int, shards: Int, gateTable: String?, primary: HttpDetailCarSource): DetailCarSource {
            val site = siteForShard(shard, shards) ?: return primary
            if (gateTable.isNullOrBlank()) return primary
            val dynamo = DynamoDbCarRepository.defaultClient()
            val mirror = CarmodooAssetSource(site, DynamoDbAssetRequestGate(dynamo, gateTable, detailSource = site))
            val primaryGate = DynamoDbAssetRequestGate(dynamo, gateTable)
            val extractor = DetailExtractor()
            val diagnostics = MirrorDiagnostics(site)
            logger.info("Detail shard {}/{} assigned source {}", shard, shards, site.sourceKey)
            return CarmodooDetailCarSource(
                { car -> mirror.collectDetail(car, extractor, diagnostics) },
                DetailCarSource { car -> primary.collect(car, primaryGate) },
                diagnostics,
            )
        }
    }
}
