package jyk.bcar.configuration

import jyk.bcar.asset.ArchiveAsset
import jyk.bcar.asset.ArchivedAsset
import jyk.bcar.asset.AssetBackfillJob
import jyk.bcar.asset.AssetBackfillPage
import jyk.bcar.asset.AssetBackfillResult
import jyk.bcar.asset.AssetBackfillRow
import jyk.bcar.asset.AssetCollectionKind
import jyk.bcar.asset.AssetImageFetcher
import jyk.bcar.asset.AssetImageRequest
import jyk.bcar.asset.AssetIncrementalJob
import jyk.bcar.asset.AssetReference
import jyk.bcar.asset.AssetSource
import jyk.bcar.asset.AssetSourceHttpException
import jyk.bcar.asset.AssetSyncJob
import jyk.bcar.asset.AssetType
import jyk.bcar.asset.AssetVehicle
import jyk.bcar.asset.CarmodooAssetSite
import jyk.bcar.asset.CarmodooAssetSource
import jyk.bcar.asset.CollectedInspectionReport
import jyk.bcar.asset.DynamoDbAssetBackfillCheckpoint
import jyk.bcar.asset.DynamoDbAssetCollectionQueue
import jyk.bcar.asset.DynamoDbAssetReferenceRepository
import jyk.bcar.asset.DynamoDbAssetRequestGate
import jyk.bcar.asset.DynamoDbAssetVehicleReader
import jyk.bcar.asset.HttpAssetImageFetcher
import jyk.bcar.asset.InspectionReportArchive
import jyk.bcar.asset.InspectionReportRepair
import jyk.bcar.asset.InspectionReportReuse
import jyk.bcar.asset.InspectionSnapshotException
import jyk.bcar.asset.R2AssetArchiveStorage
import jyk.bcar.asset.carmodooPhotoUrl
import jyk.bcar.asset.carmodooPrimaryDetailUri
import jyk.bcar.asset.matchesCarmodooActiveVehicle
import jyk.bcar.asset.sha256Hex
import jyk.bcar.automation.job.AutomationJob
import jyk.bcar.automation.job.boolOption
import jyk.bcar.automation.job.result.JobResult
import jyk.bcar.repository.DynamoDbCarRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withTimeout
import org.slf4j.LoggerFactory
import org.springframework.boot.ApplicationArguments
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.boot.context.properties.bind.Binder
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.context.annotation.Profile
import org.springframework.core.env.Environment
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import java.net.URI
import java.security.MessageDigest
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.ZoneOffset
import java.util.HexFormat

@Configuration(proxyBeanMethods = false)
@Profile("dev", "asset-sync-prod")
@ConditionalOnProperty(name = ["job"], havingValue = "asset-sync")
class AssetSyncConfiguration {
    @Bean
    fun assetSyncJob(
        environment: Environment,
        args: ApplicationArguments,
        dynamoDbProperties: DynamoDbProperties,
    ): AutomationJob<JobResult> {
        val settings = Binder.get(environment).bind("bcar.asset", AssetSyncSettings::class.java).get()
        val probe = args.boolOption("asset-probe", default = false)
        val dryRun = args.boolOption("asset-dry-run", default = false)
        val repair = args.boolOption("asset-repair", default = false)
        val snapshotRepair = args.boolOption("asset-snapshot-repair", default = false)
        val incremental = args.boolOption("asset-incremental", default = false)
        val reports = args.boolOption("asset-inspection-report", default = false)
        val kind = if (reports) AssetCollectionKind.INSPECTION_REPORT else AssetCollectionKind.PHOTOS
        val carNumber = args.assetIdentifier("car-number")
        val listingId = args.assetIdentifier("listing-id")
        val backfillId = args.assetIdentifier("asset-backfill")
        val queueSeedId = args.assetIdentifier("asset-queue-seed")
        val queueWorkerId = args.assetIdentifier("asset-queue-worker")
        val sourcePage = args.sourceQueuePage()
        val backfillLimit = args.assetIdentifier("asset-backfill-limit")?.let {
            requireNotNull(it.toIntOrNull()) { "--asset-backfill-limit must be a number" }
        }
        val shard = args.assetIdentifier("asset-backfill-shard")?.let {
            requireNotNull(it.toIntOrNull()) { "--asset-backfill-shard must be a number" }
        }
        require(!args.boolOption("asset-backfill-include-inactive", default = false)) {
            "Asset collection requires active vehicles"
        }
        val production = environment.matchesProfiles("asset-sync-prod")
        if (production) {
            require(!probe && listingId == null && settings.images.isEmpty()) {
                "Production asset sync accepts vehicle lookup, backfill, incremental collection or a vehicle queue"
            }
        }
        require(!repair || production && carNumber != null) {
            "--asset-repair requires the production asset sync profile and one --car-number"
        }
        if (snapshotRepair) {
            val inspectionRepair = reports && (queueWorkerId != null || repair)
            require(production && sourcePage == null && (queueSeedId != null || inspectionRepair)) {
                "--asset-snapshot-repair requires an active queue seed, an inspection queue worker, or a single inspection repair"
            }
        }
        require(!incremental || production) { "Incremental asset collection requires the production asset sync profile" }
        require(production || (queueSeedId == null && queueWorkerId == null)) {
            "Vehicle queue backfill requires the production asset sync profile"
        }
        require(sourcePage == null || queueSeedId != null || queueWorkerId != null) {
            "A Carmodoo source requires a vehicle queue seed or worker"
        }
        require(!reports || queueSeedId == null) { "A queue seed discovers both photos and inspection reports" }
        require(backfillId != null || backfillLimit == null && !args.containsOption("asset-backfill-include-inactive")) {
            "Backfill options require --asset-backfill"
        }
        require(backfillId == null || Regex("[A-Za-z0-9][A-Za-z0-9-]{0,39}").matches(backfillId)) {
            "--asset-backfill requires a run ID of 1 to 40 letters, digits or hyphens"
        }
        require(listOfNotNull(queueSeedId, queueWorkerId).all { Regex("[A-Za-z0-9][A-Za-z0-9-]{0,39}").matches(it) }) {
            "Vehicle queue backfill requires a run ID of 1 to 40 letters, digits or hyphens"
        }
        require(backfillLimit == null || backfillLimit in 1..25) { "--asset-backfill-limit must be 1 to 25" }
        require(
            shard == null ||
                production &&
                backfillId != null &&
                shard in 0 until DynamoDbAssetVehicleReader.BACKFILL_SHARDS &&
                backfillLimit == null,
        ) { "Shard mode requires a production active-vehicle backfill and a shard index of 0 to 999" }
        val inputs = listOf(
            probe,
            carNumber != null,
            listingId != null,
            backfillId != null,
            incremental,
            queueSeedId != null,
            queueWorkerId != null,
            settings.images.isNotEmpty(),
        )
        require(inputs.count { it } == 1) {
            "Select exactly one input: --car-number, --listing-id, --asset-backfill, --asset-incremental=true, " +
                "--asset-queue-seed, --asset-queue-worker, --asset-probe=true, or bcar.asset.images"
        }
        require(!dryRun || carNumber != null || listingId != null || backfillId != null) {
            "--asset-dry-run requires a vehicle selector or backfill ID"
        }
        require(!reports || carNumber != null || listingId != null || incremental || backfillId != null || queueWorkerId != null) {
            "--asset-inspection-report requires a vehicle selector, backfill, incremental collection or a queue worker"
        }
        require(!reports || (backfillLimit ?: 10) <= 10) {
            "Inspection report backfills process at most 10 active vehicles per page"
        }
        require(settings.images.size <= 100) { "Asset sync accepts at most 100 approved images" }

        return object : AutomationJob<JobResult> {
            override val name = "asset-sync"

            override suspend fun execute(): JobResult = DynamoDbCarRepository.defaultClient().use { dynamo ->
                val requestGate = if (production) {
                    DynamoDbAssetRequestGate(
                        dynamo,
                        settings.referenceTable,
                        kind = kind,
                        allowWorkerPacing = queueWorkerId != null && kind == AssetCollectionKind.PHOTOS,
                    )
                } else {
                    null
                }
                val carsTable = dynamoDbProperties.carsTable
                if (queueWorkerId != null) {
                    require(
                        queueSeedCheckpoint(dynamo, settings, queueWorkerId)
                            .isComplete(queueSeedScope(settings, carsTable, sourcePage, snapshotRepair)),
                    ) {
                        "Seed the active vehicle queue before starting its workers"
                    }
                }
                when {
                    probe -> runProbe(settings, dynamo)
                    queueSeedId != null && sourcePage != null -> seedCarmodooQueue(settings, dynamo, carsTable, queueSeedId, sourcePage)
                    queueSeedId != null -> seedActiveQueue(settings, dynamo, carsTable, queueSeedId, snapshotRepair)
                    reports -> collectInspectionReports(
                        settings,
                        dynamo,
                        dynamoDbProperties.carsTable,
                        carNumber,
                        listingId,
                        incremental || queueWorkerId != null,
                        dryRun,
                        requestGate,
                        backfillId,
                        backfillLimit ?: 10,
                        shard,
                        queueWorkerId,
                        sourcePage?.site,
                        repair,
                        snapshotRepair,
                    )
                    incremental || queueWorkerId != null ->
                        collectQueuedPhotos(settings, dynamo, carsTable, checkNotNull(requestGate), queueWorkerId, sourcePage?.site)
                    backfillId != null -> backfill(
                        settings,
                        dynamo,
                        dynamoDbProperties.carsTable,
                        backfillId,
                        if (shard != null) 25 else backfillLimit ?: 10,
                        dryRun,
                        shard,
                        requestGate,
                    )
                    carNumber != null || listingId != null -> lookupAndArchive(
                        settings,
                        dynamo,
                        dynamoDbProperties.carsTable,
                        carNumber,
                        listingId,
                        dryRun,
                        requestGate,
                        repair,
                    )
                    else -> archiveApprovedImages(settings, dynamo)
                }
            }
        }
    }

    private fun queueSeedCheckpoint(dynamo: DynamoDbClient, settings: AssetSyncSettings, runId: String) =
        DynamoDbAssetBackfillCheckpoint(dynamo, settings.referenceTable, "queued:$runId", leaseDuration = Duration.ofMinutes(95))

    private fun queueSeedScope(
        settings: AssetSyncSettings,
        carsTable: String,
        source: SourceQueuePage? = null,
        snapshotRepair: Boolean = false,
    ): String =
        sha256Hex(
            (
                listOf(carsTable, settings.r2.endpoint, settings.r2.bucket) + listOfNotNull(
                    source?.let {
                        "${it.site.slug}:${it.page}:${it.limit}"
                    },
                    "stored-inspection-html".takeIf { snapshotRepair },
                )
            ).joinToString("\n").encodeToByteArray(),
        )

    private suspend fun seedActiveQueue(
        settings: AssetSyncSettings,
        dynamo: DynamoDbClient,
        carsTable: String,
        runId: String,
        snapshotRepair: Boolean,
    ): JobResult = queueSeedCheckpoint(dynamo, settings, runId).use(
        queueSeedScope(settings, carsTable, snapshotRepair = snapshotRepair),
    ) { after, complete, advance ->
        if (complete) return@use AssetLookupResult("active vehicle queue already seeded")
        val reader = DynamoDbAssetVehicleReader(dynamo, carsTable)
        val photos = DynamoDbAssetCollectionQueue(dynamo, settings.referenceTable, backfillRunId = runId)
        val references = DynamoDbAssetReferenceRepository(dynamo, settings.referenceTable)
        val reports = DynamoDbAssetCollectionQueue(
            dynamo,
            settings.referenceTable,
            AssetCollectionKind.INSPECTION_REPORT,
            backfillRunId = runId,
        )
        var cursor = after
        var photoCount = 0
        var reportCount = 0
        do {
            val page = reader.backfillPage(cursor, 100)
            for (row in page.rows) {
                val vehicle = row.vehicle ?: continue
                if (!snapshotRepair && vehicle.imageUrls.any(String::isNotBlank) && photos.seed(vehicle)) photoCount++
                val source = vehicle.inspectionSource()?.takeIf(InspectionReportArchive::accepts) ?: continue
                if (snapshotRepair && !InspectionReportReuse.hasOriginalWithoutSnapshot(source, references.findInspectionHistory(source))) {
                    continue
                }
                if (reports.seed(vehicle)) reportCount++
            }
            if (!page.hasMore) {
                advance(null, true)
                break
            }
            cursor = page.rows.lastOrNull()?.carNumber ?: error("Active queue seed cursor did not advance")
            advance(cursor, false)
        } while (true)
        AssetLookupResult("active queue seeded: $photoCount new photo tasks, $reportCount new inspection tasks")
    }

    private suspend fun seedCarmodooQueue(
        settings: AssetSyncSettings,
        dynamo: DynamoDbClient,
        carsTable: String,
        runId: String,
        source: SourceQueuePage,
    ): JobResult = queueSeedCheckpoint(dynamo, settings, runId).use(queueSeedScope(settings, carsTable, source)) { _, complete, advance ->
        if (complete) return@use AssetLookupResult("Carmodoo source queue already seeded")
        val gate = DynamoDbAssetRequestGate(dynamo, settings.referenceTable, detailSource = source.site)
        val observations = CarmodooAssetSource(source.site, gate).readPage(source.page, source.limit)
        val reader = DynamoDbAssetVehicleReader(dynamo, carsTable)
        val photos = DynamoDbAssetCollectionQueue(dynamo, settings.referenceTable, backfillRunId = runId)
        val reports = DynamoDbAssetCollectionQueue(
            dynamo,
            settings.referenceTable,
            AssetCollectionKind.INSPECTION_REPORT,
            backfillRunId = runId,
        )
        var matched = 0
        var photoCount = 0
        var reportCount = 0
        for (observed in observations) {
            val active = reader.findActiveByCarNumber(observed.carNumber) ?: continue
            if (!matchesCarmodooActiveVehicle(active, observed, source.site)) continue
            matched++
            if (observed.imageUrls.isNotEmpty() && photos.seed(active, observed)) photoCount++
            if (observed.inspectionSource() != null && reports.seed(active, observed)) reportCount++
        }
        advance(null, true)
        AssetLookupResult(
            "Carmodoo queue seeded for ${source.site.slug}: $matched of ${observations.size} matched, " +
                "$photoCount new photo tasks, $reportCount new inspection tasks",
        )
    }

    private suspend fun collectQueuedPhotos(
        settings: AssetSyncSettings,
        dynamo: DynamoDbClient,
        carsTable: String,
        requestGate: DynamoDbAssetRequestGate,
        queueWorkerId: String?,
        site: CarmodooAssetSite?,
    ): JobResult {
        val source = site?.let { AssetVehicleSourceSettings(it.origin, it.imageHosts) }
            ?: requireNotNull(settings.vehicleSource) { "Configure the approved bcar.asset.vehicle-source" }
        val reader = DynamoDbAssetVehicleReader(dynamo, carsTable)
        val queue = DynamoDbAssetCollectionQueue(dynamo, settings.referenceTable, backfillRunId = queueWorkerId)
        val siteGates = site
            ?.let {
                it.siteHosts.associateWith {
                    DynamoDbAssetRequestGate(
                        dynamo,
                        settings.referenceTable,
                        detailSource = site,
                    )
                }
            }.orEmpty()
        return r2Client(settings.r2).use { s3 ->
            val approved = mutableSetOf<AssetSource>()
            val fetcher = HttpAssetImageFetcher(
                source.allowedImageHosts,
                { image, _ -> image in approved },
                upgradeHttp = true,
                requestGate = requestGate,
                hostRequestGates = siteGates,
            )
            val references = DynamoDbAssetReferenceRepository(dynamo, settings.referenceTable)
            val storage = R2AssetArchiveStorage.forPhotos(s3, settings.r2.bucket)
            val archive = ArchiveAsset({ it in approved }, storage, references)
            AssetIncrementalJob(queue, reader::findActiveByCarNumber) { vehicle, active, observedAt ->
                require(site == null || vehicle.sourceKey == site.sourceKey)
                val requests = vehicle.imageRequests(source.baseUri).filter(fetcher::accepts)
                approved.clear()
                requests.mapTo(approved, AssetImageRequest::source)
                val collector = AssetBackfillJob(
                    fetcher,
                    archive,
                    { requests },
                    references,
                    Clock.fixed(observedAt, ZoneOffset.UTC),
                    reusablePhotos = { car, sources ->
                        if (queueWorkerId == null) {
                            emptyMap()
                        } else {
                            val linked = if (site == null) {
                                emptyMap()
                            } else {
                                reuseCarmodooPhotos(sources, active, site, observedAt, references, storage)
                            }
                            linked + references.findReusablePhotos(car, sources - linked.keys).filterValues { storage.hasPhoto(it) }
                        }
                    },
                    saveReusedObservation = site != null,
                    downloadConcurrency = if (queueWorkerId == null) 1 else BACKFILL_DOWNLOAD_CONCURRENCY,
                )
                val page = AssetBackfillPage(listOf(AssetBackfillRow(vehicle.carNumber, vehicle)), hasMore = false)
                if (queueWorkerId == null) {
                    collector.execute(page) { _, _ -> }
                } else {
                    withTimeout(360_000) { collector.execute(page) { _, _ -> } }
                }
            }.execute(limit = 20, stopAfter = queueWorkerId?.let { Instant.now().plus(Duration.ofMinutes(80)) })
        }
    }

    private suspend fun reuseCarmodooPhotos(
        sources: List<AssetSource>,
        active: AssetVehicle,
        site: CarmodooAssetSite,
        observedAt: Instant,
        references: DynamoDbAssetReferenceRepository,
        storage: R2AssetArchiveStorage,
    ): Map<AssetSource, ArchivedAsset> {
        val requested = sources.associateBy { carmodooPhotoUrl(site.origin, it.sourceUrl, site.imageHosts) }
        val activeSources = active.imageUrls.indices
            .mapNotNull(active::imageSource)
            .mapNotNull { source ->
                val url = carmodooPhotoUrl(carmodooPrimaryDetailUri, source.sourceUrl, site.imageHosts)
                source.takeIf { url != null && url in requested }?.let { it to url }
            }.toMap()
        if (activeSources.isEmpty()) return emptyMap()
        val candidates = references
            .findReusablePhotos(
                active,
                activeSources.keys.toList(),
            ).entries
            .groupBy { activeSources.getValue(it.key) }
        return candidates
            .mapNotNull { (url, versions) ->
                val asset = versions
                    .map { it.value }
                    .distinctBy(ArchivedAsset::sha256)
                    .singleOrNull()
                    ?.takeIf { storage.hasPhoto(it) } ?: return@mapNotNull null
                val source = requested.getValue(url)
                source to references.saveIfAbsent(AssetReference(source, asset, observedAt)).asset
            }.toMap()
    }

    private suspend fun collectInspectionReports(
        settings: AssetSyncSettings,
        dynamo: DynamoDbClient,
        carsTable: String,
        carNumber: String?,
        listingId: String?,
        incremental: Boolean,
        dryRun: Boolean,
        requestGate: DynamoDbAssetRequestGate?,
        backfillId: String?,
        limit: Int,
        shard: Int?,
        queueWorkerId: String?,
        site: CarmodooAssetSite?,
        repair: Boolean,
        snapshotRepair: Boolean,
    ): JobResult {
        val reader = DynamoDbAssetVehicleReader(dynamo, carsTable)
        val selected = if (incremental || backfillId != null) {
            null
        } else {
            requireNotNull(
                if (carNumber != null) reader.findActiveByCarNumber(carNumber) else reader.findActiveByListingId(checkNotNull(listingId)),
            ) { "No active vehicle matched the inspection report selection" }
        }
        if (dryRun && !repair) {
            if (backfillId != null) {
                val page = reader.backfillPage(null, limit, shard)
                val eligible = page.rows.count { it.vehicle?.inspectionSource()?.let(InspectionReportArchive::accepts) == true }
                return AssetLookupResult("inspection report backfill preview: ${page.rows.size} rows, $eligible supported links")
            }
            val eligible = selected?.inspectionSource()?.let(InspectionReportArchive::accepts) == true
            return AssetLookupResult("selected one vehicle, supported inspection report link: $eligible (dry run)")
        }

        return r2Client(settings.r2).use { s3 ->
            val storage = R2AssetArchiveStorage(s3, settings.r2.bucket)
            val references = DynamoDbAssetReferenceRepository(dynamo, settings.referenceTable)
            val collector = InspectionReportArchive(
                ArchiveAsset(
                    InspectionReportArchive::canRetain,
                    storage,
                    references,
                    keyPrefix = "inspection/sha256",
                ),
                requestGate,
                requestDelay = if (requestGate == null) Duration.ofSeconds(1) else Duration.ZERO,
                downloadConcurrency = if (backfillId != null || queueWorkerId != null) BACKFILL_DOWNLOAD_CONCURRENCY else 1,
            )
            if (selected != null) {
                if (!repair) return@use archiveReport(collector, selected, skipMissing = false)
                val source = selected.inspectionSource()?.takeIf(InspectionReportArchive::accepts)
                    ?: return@use AssetLookupResult("no supported inspection report link")
                val plan = withTimeout(90_000) {
                    InspectionReportReuse(references::findInspectionHistory, storage::readInspection).inspect(source)
                }
                if (dryRun) {
                    val gap = when (plan) {
                        InspectionReportRepair.MissingOriginal -> "missing original"
                        InspectionReportRepair.UnusableOriginal -> "ambiguous or unverifiable original"
                        is InspectionReportRepair.Complete -> "report already complete"
                        is InspectionReportRepair.MissingSnapshot -> "missing view ZIP"
                    }
                    return@use AssetLookupResult("inspection repair preview: $gap (dry run)")
                }
                if (reader.findActiveByCarNumber(selected.carNumber) != selected) {
                    return@use AssetLookupResult("inspection repair skipped: active vehicle detail changed")
                }
                return@use archiveReport(
                    collector,
                    selected,
                    skipMissing = true,
                    finishOriginalOnSnapshotBadRequest = true,
                    snapshotRepair = snapshotRepair,
                    planRepair = { plan },
                )
            }
            if (backfillId != null) {
                val scope = sha256Hex(
                    listOf(
                        carsTable,
                        settings.r2.endpoint,
                        settings.r2.bucket,
                        shard?.let { "$it/${DynamoDbAssetVehicleReader.BACKFILL_SHARDS}" },
                    ).filterNotNull()
                        .joinToString("\n")
                        .encodeToByteArray(),
                )
                val runId = shard?.let { "inspection:shard:$backfillId:$it" } ?: "inspection:$backfillId"
                val checkpoint = DynamoDbAssetBackfillCheckpoint(
                    dynamo,
                    settings.referenceTable,
                    runId,
                    leaseDuration = Duration.ofMinutes(if (shard == null) 35 else 95),
                )
                return@use backfillReports(collector, reader, checkpoint, scope, limit, shard)
            }
            val kind = AssetCollectionKind.INSPECTION_REPORT
            val queue = DynamoDbAssetCollectionQueue(dynamo, settings.referenceTable, kind, backfillRunId = queueWorkerId)
            val reuse = queueWorkerId?.let { InspectionReportReuse(references::findInspectionHistory, storage::readInspection) }
            AssetIncrementalJob(queue, reader::findActiveByCarNumber, kind = kind) { vehicle, active, observedAt ->
                require(site == null || vehicle.sourceKey == site.sourceKey)
                archiveReport(
                    collector,
                    vehicle,
                    skipMissing = true,
                    finishOriginalOnSnapshotBadRequest = queueWorkerId != null,
                    snapshotRepair = snapshotRepair,
                    planRepair = { source -> if (site == null) reuse?.inspect(source) else null },
                ) { source ->
                    if (site == null) {
                        null
                    } else {
                        val archived = checkNotNull(reuse)
                        archived.findComplete(source) ?: reuseCarmodooReport(source, active, observedAt, references, archived)
                    }
                }
            }.execute(limit = 10, stopAfter = queueWorkerId?.let { Instant.now().plus(Duration.ofMinutes(80)) })
        }
    }

    private suspend fun reuseCarmodooReport(
        source: AssetSource,
        active: AssetVehicle,
        observedAt: Instant,
        references: DynamoDbAssetReferenceRepository,
        reuse: InspectionReportReuse,
    ): CollectedInspectionReport? {
        val primary = active.inspectionSource()?.takeIf { it.sourceUrl == source.sourceUrl } ?: return null
        val report = reuse.findComplete(primary) ?: return null
        val original = references.saveIfAbsent(report.original.copy(source = source, collectedAt = observedAt))
        val snapshot = report.snapshot?.let {
            references.saveIfAbsent(
                it.copy(source = source.copy(type = AssetType.PERFORMANCE_REPORT_SNAPSHOT), collectedAt = observedAt),
            )
        }
        return CollectedInspectionReport(original, snapshot)
    }

    private suspend fun backfillReports(
        collector: InspectionReportArchive,
        reader: DynamoDbAssetVehicleReader,
        checkpoint: DynamoDbAssetBackfillCheckpoint,
        scope: String,
        limit: Int,
        shard: Int?,
    ): JobResult = checkpoint.use(scope) { after, complete, advance ->
        if (complete) return@use AssetLookupResult("inspection report backfill was already complete")
        var cursor = after
        var scanned = 0
        do {
            val page = reader.backfillPage(cursor, limit, shard)
            check(!page.hasMore || page.rows.isNotEmpty()) { "Inspection report backfill could not advance" }
            for (row in page.rows) {
                val vehicle = row.vehicle?.let { reader.findActiveByCarNumber(it.carNumber) }
                if (vehicle != null) {
                    val result = archiveReport(collector, vehicle, skipMissing = true)
                    logger.info("Listing {} inspection report collection. {}", vehicle.detailPageNum, result.message)
                    if (!result.success) return@use result
                }
                advance(row.carNumber, false)
                cursor = row.carNumber
                scanned++
            }
            if (!page.hasMore) {
                advance(null, true)
                return@use AssetLookupResult("inspection report backfill: scanned $scanned rows, scan complete")
            }
        } while (shard != null)
        AssetLookupResult("inspection report backfill: scanned $scanned rows, run again with the same ID to continue")
    }

    private suspend fun archiveReport(
        collector: InspectionReportArchive,
        vehicle: AssetVehicle,
        skipMissing: Boolean,
        finishOriginalOnSnapshotBadRequest: Boolean = false,
        snapshotRepair: Boolean = false,
        planRepair: suspend (AssetSource) -> InspectionReportRepair? = { null },
        findReusable: suspend (AssetSource) -> CollectedInspectionReport? = { null },
    ): AssetBackfillResult {
        val source = vehicle.inspectionSource()?.takeIf(InspectionReportArchive::accepts)
            ?: return AssetBackfillResult(skipMissing, "no supported inspection report link")
        return try {
            val repair = withTimeout(90_000) { planRepair(source) }
            if (repair == InspectionReportRepair.UnusableOriginal) {
                return AssetBackfillResult(true, "inspection repair skipped: ambiguous or unverifiable original")
            }
            val existing = (repair as? InspectionReportRepair.Complete)?.report ?: withTimeout(90_000) { findReusable(source) }
            if (existing != null) return AssetBackfillResult(true, "reused inspection report from R2", reusedAssets = 1)
            if (snapshotRepair && repair !is InspectionReportRepair.MissingSnapshot) {
                return AssetBackfillResult(true, "inspection ZIP repair skipped: no verified archived HTML")
            }
            val report = withTimeout(90_000) {
                if (repair is InspectionReportRepair.MissingSnapshot) {
                    collector.rebuildSnapshot(repair.reference, repair.bytes)
                } else {
                    collector.collect(source)
                }
            }
            if (repair is InspectionReportRepair.MissingSnapshot) {
                return AssetBackfillResult(true, "rebuilt inspection view ZIP from R2 original", archivedAssets = 1, reusedAssets = 1)
            }
            val original = report.original.asset
            val snapshot = report.snapshot
                ?.asset
                ?.sizeBytes
                ?.let { ", $it snapshot bytes" }
                .orEmpty()
            AssetBackfillResult(
                true,
                "archived inspection report (${original.sizeBytes} bytes, ${original.contentType}$snapshot)",
                archivedAssets = 1,
            )
        } catch (ex: InspectionSnapshotException) {
            val status = (ex.cause as? AssetSourceHttpException)?.status
            val permanent = status in setOf(404, 410) ||
                ex.cause is IllegalArgumentException ||
                (finishOriginalOnSnapshotBadRequest && status == 400)
            AssetBackfillResult(
                skipMissing && permanent,
                "archived inspection report original (${ex.archivedOriginal.asset.sizeBytes} bytes), snapshot incomplete (${ex.reason})",
                status,
                originalOnlyAssets = 1,
            )
        } catch (ex: CancellationException) {
            throw ex
        } catch (ex: AssetSourceHttpException) {
            AssetBackfillResult(skipMissing && ex.status in setOf(404, 410), "inspection source HTTP ${ex.status}", ex.status)
        } catch (_: IllegalArgumentException) {
            AssetBackfillResult(skipMissing, "inspection report failed validation")
        } catch (ex: Exception) {
            AssetBackfillResult(false, "inspection collection failed (${ex.javaClass.simpleName})")
        }
    }

    private suspend fun backfill(
        settings: AssetSyncSettings,
        dynamo: DynamoDbClient,
        carsTable: String,
        runId: String,
        limit: Int,
        dryRun: Boolean,
        shard: Int?,
        requestGate: DynamoDbAssetRequestGate?,
    ): JobResult {
        val source = requireNotNull(settings.vehicleSource) {
            "Configure the approved bcar.asset.vehicle-source before backfilling images"
        }
        val reader = DynamoDbAssetVehicleReader(dynamo, carsTable)
        val fetcher = HttpAssetImageFetcher(
            source.allowedImageHosts,
            { _, _ -> true }, // Only requests selected below are submitted. The fetcher checks each redirect's host.
            upgradeHttp = true,
            requestDelay = if (requestGate == null) Duration.ofSeconds(1) else Duration.ZERO,
            requestGate = requestGate,
        )

        fun requestsFor(vehicle: AssetVehicle) = vehicle.imageRequests(source.baseUri).filter(fetcher::accepts)

        if (dryRun) {
            val page = reader.backfillPage(null, limit, shard)
            val photosPerVehicle = page.rows.mapNotNull { it.vehicle }.map { requestsFor(it).size }
            return AssetLookupResult(
                "backfill preview: ${page.rows.size} rows, ${photosPerVehicle.count { it > 0 }} vehicles with " +
                    "${photosPerVehicle.sum()} eligible photo URLs (dry run)",
            )
        }

        val scope = listOf(
            carsTable,
            settings.r2.endpoint.toASCIIString(),
            settings.r2.bucket,
            "false", // Keep the same scope as existing active-vehicle checkpoints.
            source.baseUri.toASCIIString(),
            source.allowedImageHosts
                .map(String::lowercase)
                .sorted()
                .joinToString(","),
        ).joinToString("\n")
        val shardScope = shard?.let { "\nshard=$it/${DynamoDbAssetVehicleReader.BACKFILL_SHARDS}" }.orEmpty()
        val scopeId = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest((scope + shardScope).encodeToByteArray()))
        val checkpoint = DynamoDbAssetBackfillCheckpoint(
            dynamo,
            settings.referenceTable,
            shard?.let { "shard:$runId:$it" } ?: runId,
            leaseDuration = Duration.ofMinutes(if (shard == null) 35 else 95),
        )
        return checkpoint.use(scopeId) { after, complete, advance ->
            if (complete) return@use AssetLookupResult("backfill scan was already complete")
            r2Client(settings.r2).use { s3 ->
                val approved = mutableSetOf<AssetSource>()
                val references = DynamoDbAssetReferenceRepository(dynamo, settings.referenceTable)
                val archive = ArchiveAsset(
                    { it in approved },
                    R2AssetArchiveStorage.forPhotos(s3, settings.r2.bucket),
                    references,
                )
                var cursor = after
                AssetBackfillJob(
                    fetcher,
                    archive,
                    requestsFor = { vehicle ->
                        requestsFor(vehicle).also { requests ->
                            approved.clear()
                            requests.mapTo(approved, AssetImageRequest::source)
                        }
                    },
                    currentPhotos = references,
                    refreshVehicle = { reader.findActiveByCarNumber(it.carNumber) },
                    downloadConcurrency = if (shard == null) 1 else BACKFILL_DOWNLOAD_CONCURRENCY,
                ).executePages(
                    readPage = { reader.backfillPage(cursor, limit, shard) },
                    advance = { carNumber, done ->
                        advance(carNumber, done)
                        cursor = carNumber
                    },
                    singlePage = shard == null,
                )
            }
        }
    }

    private suspend fun lookupAndArchive(
        settings: AssetSyncSettings,
        dynamo: DynamoDbClient,
        carsTable: String,
        carNumber: String?,
        listingId: String?,
        dryRun: Boolean,
        requestGate: DynamoDbAssetRequestGate?,
        repair: Boolean,
    ): JobResult {
        val reader = DynamoDbAssetVehicleReader(dynamo, carsTable)
        val vehicle = requireNotNull(
            if (carNumber != null) reader.findActiveByCarNumber(carNumber) else reader.findActiveByListingId(checkNotNull(listingId)),
        ) { "No active vehicle matched the asset selection" }
        if (repair) return repairPhotos(settings, dynamo, reader, vehicle, checkNotNull(requestGate), dryRun)
        if (dryRun) {
            val count = vehicle.imageUrls.count(String::isNotBlank)
            return AssetLookupResult("selected one vehicle with $count stored image URLs (dry run)")
        }

        val source = requireNotNull(settings.vehicleSource) {
            "Configure the approved bcar.asset.vehicle-source before archiving stored image URLs"
        }
        val requests = vehicle.imageRequests(source.baseUri)
        require(requests.size in 1..100) { "The selected vehicle must have 1 to 100 stored image URLs" }
        val approved = requests.map(AssetImageRequest::source).toSet()
        val fetcher = HttpAssetImageFetcher(
            source.allowedImageHosts,
            { image, _ -> image in approved },
            upgradeHttp = true,
            requestGate = requestGate,
        )
        return archive(settings, dynamo, requests, fetcher, vehicle)
    }

    private suspend fun repairPhotos(
        settings: AssetSyncSettings,
        dynamo: DynamoDbClient,
        reader: DynamoDbAssetVehicleReader,
        vehicle: AssetVehicle,
        requestGate: DynamoDbAssetRequestGate,
        dryRun: Boolean,
    ): JobResult = r2Client(settings.r2).use { s3 ->
        val observedAt = Instant.now()
        val source = requireNotNull(settings.vehicleSource) { "Configure the approved bcar.asset.vehicle-source" }
        val imageRequests = vehicle.imageRequests(source.baseUri)
        val approved = imageRequests.map(AssetImageRequest::source).toSet()
        val fetcher = HttpAssetImageFetcher(
            source.allowedImageHosts,
            { photo, _ -> photo in approved },
            upgradeHttp = true,
            requestGate = requestGate,
        )
        val requests = imageRequests.filter(fetcher::accepts)
        val references = DynamoDbAssetReferenceRepository(dynamo, settings.referenceTable)
        val storage = R2AssetArchiveStorage.forPhotos(s3, settings.r2.bucket)
        val reusable = references.findReusablePhotos(vehicle, requests.map(AssetImageRequest::source)).filterValues { storage.hasPhoto(it) }
        if (dryRun) {
            return@use AssetLookupResult("photo repair preview: ${requests.size - reusable.size} gaps, ${reusable.size} reusable (dry run)")
        }
        if (requests.size == reusable.size) return@use AssetLookupResult("all eligible photos already archived")
        val collector = AssetBackfillJob(
            fetcher,
            ArchiveAsset({ it in approved }, storage, references),
            { requests },
            currentPhotos = { photos ->
                if (photos.versionsByOrder.isNotEmpty() && reader.findActiveByCarNumber(vehicle.carNumber) == vehicle) {
                    references.saveCurrent(photos)
                }
            },
            clock = Clock.fixed(observedAt, ZoneOffset.UTC),
            refreshVehicle = { reader.findActiveByCarNumber(it.carNumber)?.takeIf(vehicle::equals) },
            reusablePhotos = { _, _ -> reusable },
        )
        collector.execute(AssetBackfillPage(listOf(AssetBackfillRow(vehicle.carNumber, vehicle)), hasMore = false)) { _, _ -> }
    }

    private suspend fun archiveApprovedImages(settings: AssetSyncSettings, dynamo: DynamoDbClient): JobResult {
        val allowed = settings.images.associate { it.request.source to it.allowedUrls }
        require(allowed.size == settings.images.size) { "Duplicate asset input" }
        val hosts = allowed.values
            .flatten()
            .map { checkNotNull(it.host) }
            .toSet()
        val fetcher = HttpAssetImageFetcher(hosts, { source, uri -> allowed[source]?.contains(uri) == true })
        return archive(settings, dynamo, settings.images.map { it.request }, fetcher)
    }

    private suspend fun archive(
        settings: AssetSyncSettings,
        dynamo: DynamoDbClient,
        requests: List<AssetImageRequest>,
        fetcher: AssetImageFetcher,
        vehicle: AssetVehicle? = null,
    ): JobResult = r2Client(settings.r2).use { s3 ->
        val approved = requests.map(AssetImageRequest::source).toSet()
        val references = DynamoDbAssetReferenceRepository(dynamo, settings.referenceTable)
        val archive = ArchiveAsset(
            { it in approved },
            R2AssetArchiveStorage.forPhotos(s3, settings.r2.bucket),
            references,
        )
        val completed: (suspend (Instant, List<AssetReference>) -> Unit)? = vehicle?.let {
            { observedAt, archived -> references.saveCurrent(it.observedPhotos(observedAt, archived)) }
        }
        AssetSyncJob(requests, fetcher, archive, completed).execute()
    }

    private suspend fun runProbe(settings: AssetSyncSettings, dynamo: DynamoDbClient): JobResult =
        r2Client(settings.r2).use { s3 ->
            AssetSyncProbe(
                s3,
                settings.r2.bucket,
                dynamo,
                settings.referenceTable,
                R2AssetArchiveStorage(s3, settings.r2.bucket),
                DynamoDbAssetReferenceRepository(dynamo, settings.referenceTable),
            ).execute()
        }

    private fun r2Client(settings: AssetR2Settings) = R2AssetArchiveStorage.r2Client(
        settings.endpoint,
        StaticCredentialsProvider.create(AwsBasicCredentials.create(settings.accessKeyId, settings.secretAccessKey)),
    )

    private fun ApplicationArguments.assetIdentifier(name: String): String? {
        if (!containsOption(name)) return null
        val values = getOptionValues(name)
        return requireNotNull(values?.singleOrNull()?.trim()?.takeIf(String::isNotEmpty)) {
            "Specify one value for --$name"
        }
    }

    private fun ApplicationArguments.sourceQueuePage(): SourceQueuePage? {
        val source = assetIdentifier("asset-queue-source")
        val page = assetIdentifier("asset-source-page")
        val limit = assetIdentifier("asset-source-limit")
        if (source == null && page == null && limit == null) return null
        val site = requireNotNull(CarmodooAssetSite.entries.find { it.slug == source && it != CarmodooAssetSite.GYEONGGICAR }) {
            "Choose an enabled Carmodoo source"
        }
        return SourceQueuePage(
            site,
            requireNotNull(page?.toIntOrNull()?.takeIf { it in 1..1000 && (!site.homeFeed || it == 1) }) { "Invalid Carmodoo source page" },
            requireNotNull(limit?.toIntOrNull()?.takeIf { it in 1..20 }) { "Carmodoo source limit must be 1 to 20" },
        )
    }

    private data class SourceQueuePage(
        val site: CarmodooAssetSite,
        val page: Int,
        val limit: Int,
    )

    private companion object {
        const val BACKFILL_DOWNLOAD_CONCURRENCY = 3
        val logger = LoggerFactory.getLogger(AssetSyncConfiguration::class.java)
    }

    private class AssetLookupResult(
        override val message: String,
    ) : JobResult {
        override val success = true
    }
}

internal class AssetSyncSettings(
    val referenceTable: String,
    val r2: AssetR2Settings,
    val images: List<ApprovedAssetImage> = emptyList(),
    val vehicleSource: AssetVehicleSourceSettings? = null,
)

internal class AssetR2Settings(
    val endpoint: URI,
    val bucket: String,
    val accessKeyId: String,
    val secretAccessKey: String,
)

internal class AssetVehicleSourceSettings(
    val baseUri: URI,
    val allowedImageHosts: Set<String>,
) {
    init {
        require(baseUri.scheme == "https" && baseUri.host != null && baseUri.userInfo == null)
        require(allowedImageHosts.isNotEmpty())
    }
}

internal class ApprovedAssetImage(
    listingId: String,
    sourceUrl: String,
    order: Int,
    baseUri: URI,
    val allowedUrls: Set<URI>,
) {
    val request = AssetImageRequest(AssetSource(listingId, sourceUrl, AssetType.VEHICLE_IMAGE, order), baseUri)

    init {
        require(allowedUrls.isNotEmpty() && allowedUrls.all { it.scheme == "https" && it.host != null }) {
            "Each image requires explicit HTTPS URL approvals"
        }
    }
}
