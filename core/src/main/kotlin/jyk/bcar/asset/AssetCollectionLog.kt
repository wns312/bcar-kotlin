package jyk.bcar.asset

import org.slf4j.LoggerFactory

enum class AssetCollectionStage { DETAIL, INCREMENTAL, BACKFILL }

enum class AssetCollectionOutcome { QUEUED, PROCESSED, SUPERSEDED, DEFERRED }

private val assetCollectionLogger = LoggerFactory.getLogger("jyk.bcar.asset.CollectionBySource")
private val sourceKeyPattern = Regex("[a-z][a-z0-9-]{0,39}(?::[a-z0-9-]{1,40})?")

fun logAssetCollection(
    sourceKey: String,
    kind: AssetCollectionKind,
    stage: AssetCollectionStage,
    outcome: AssetCollectionOutcome,
    result: AssetBackfillResult? = null,
) {
    assetCollectionLogger.info(
        "ASSET_COLLECTION source={} kind={} stage={} outcome={} http={} archived={} reused={} originalOnly={} invalidPhotos={}",
        sourceKey.takeIf(sourceKeyPattern::matches) ?: "unknown",
        kind.name.lowercase(),
        stage.name.lowercase(),
        outcome.name.lowercase(),
        result?.sourceStatus ?: 0,
        result?.archivedAssets ?: 0,
        result?.reusedAssets ?: 0,
        result?.originalOnlyAssets ?: 0,
        result?.invalidPhotoAssets ?: 0,
    )
}
