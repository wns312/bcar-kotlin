package jyk.bcar.asset

import jyk.bcar.automation.job.act.sources.detail.DetailExtractor
import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail
import jyk.bcar.port.DetailCarSource
import jyk.bcar.repository.DynamoDbCarRepository
import jyk.bcar.source.HttpDetailCarSource
import org.slf4j.LoggerFactory

class CarmodooDetailCarSource internal constructor(
    private val mirror: suspend (Car) -> CarDetail?,
    private val primary: DetailCarSource,
) : DetailCarSource {
    override suspend fun collect(car: Car): CarDetail = mirror(car) ?: primary.collect(car)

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

        fun supportsGatedRefresh(shards: Int): Boolean = shards == sites.size

        internal fun siteForShard(shard: Int, shards: Int): CarmodooAssetSite? =
            sites.getOrNull(shard).takeIf { shards == sites.size }

        fun forShard(shard: Int, shards: Int, gateTable: String?, primary: HttpDetailCarSource): DetailCarSource {
            val site = siteForShard(shard, shards) ?: return primary
            if (gateTable.isNullOrBlank()) return primary
            val dynamo = DynamoDbCarRepository.defaultClient()
            val mirror = CarmodooAssetSource(site, DynamoDbAssetRequestGate(dynamo, gateTable, detailSource = site))
            val primaryGate = DynamoDbAssetRequestGate(dynamo, gateTable)
            val extractor = DetailExtractor()
            logger.info("Detail shard {}/{} assigned source {}", shard, shards, site.sourceKey)
            return CarmodooDetailCarSource(
                { car -> mirror.collectDetail(car, extractor) },
                DetailCarSource { car -> primary.collect(car, primaryGate) },
            )
        }
    }
}
