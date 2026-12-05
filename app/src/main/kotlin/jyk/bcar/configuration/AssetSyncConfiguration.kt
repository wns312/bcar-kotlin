package jyk.bcar.configuration

import jyk.bcar.asset.ArchiveAsset
import jyk.bcar.asset.AssetBackfillJob
import jyk.bcar.asset.AssetBackfillPage
import jyk.bcar.asset.AssetBackfillRow
import jyk.bcar.asset.AssetImageFetcher
import jyk.bcar.asset.AssetImageRequest
import jyk.bcar.asset.AssetIncrementalJob
import jyk.bcar.asset.AssetReference
import jyk.bcar.asset.AssetSource
import jyk.bcar.asset.AssetSyncJob
import jyk.bcar.asset.AssetType
import jyk.bcar.asset.AssetVehicle
import jyk.bcar.asset.DynamoDbAssetBackfillCheckpoint
import jyk.bcar.asset.DynamoDbAssetPhotoQueue
import jyk.bcar.asset.DynamoDbAssetReferenceRepository
import jyk.bcar.asset.DynamoDbAssetRequestGate
import jyk.bcar.asset.DynamoDbAssetVehicleReader
import jyk.bcar.asset.HttpAssetImageFetcher
import jyk.bcar.asset.R2AssetArchiveStorage
import jyk.bcar.automation.job.AutomationJob
import jyk.bcar.automation.job.boolOption
import jyk.bcar.automation.job.result.JobResult
import jyk.bcar.repository.DynamoDbCarRepository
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
        val incremental = args.boolOption("asset-incremental", default = false)
        val carNumber = args.assetIdentifier("car-number")
        val listingId = args.assetIdentifier("listing-id")
        val backfillId = args.assetIdentifier("asset-backfill")
        val backfillLimit = args.assetIdentifier("asset-backfill-limit")?.let {
            requireNotNull(it.toIntOrNull()) { "--asset-backfill-limit must be a number" }
        }
        val shard = args.assetIdentifier("asset-backfill-shard")?.let {
            requireNotNull(it.toIntOrNull()) { "--asset-backfill-shard must be a number" }
        }
        val includeInactive = args.boolOption("asset-backfill-include-inactive", default = false)
        val production = environment.matchesProfiles("asset-sync-prod")
        if (production) {
            require(!probe && listingId == null && settings.images.isEmpty()) {
                "Production asset sync accepts --car-number, --asset-backfill, or --asset-incremental"
            }
        }
        require(!incremental || production) { "Incremental photo collection requires the production asset sync profile" }
        require(backfillId != null || backfillLimit == null && !args.containsOption("asset-backfill-include-inactive")) {
            "Backfill options require --asset-backfill"
        }
        require(backfillId == null || Regex("[A-Za-z0-9][A-Za-z0-9-]{0,39}").matches(backfillId)) {
            "--asset-backfill requires a run ID of 1 to 40 letters, digits or hyphens"
        }
        require(backfillLimit == null || backfillLimit in 1..25) { "--asset-backfill-limit must be 1 to 25" }
        require(
            shard == null ||
                production &&
                backfillId != null &&
                shard in 0 until DynamoDbAssetVehicleReader.BACKFILL_SHARDS &&
                backfillLimit == null &&
                !includeInactive,
        ) { "Shard mode requires a production active-vehicle backfill and a shard index of 0 to 999" }
        val inputs = listOf(probe, carNumber != null, listingId != null, backfillId != null, incremental, settings.images.isNotEmpty())
        require(inputs.count { it } == 1) {
            "Select exactly one input: --car-number, --listing-id, --asset-backfill, --asset-incremental=true, " +
                "--asset-probe=true, or bcar.asset.images"
        }
        require(!dryRun || carNumber != null || listingId != null || backfillId != null) {
            "--asset-dry-run requires a vehicle selector or backfill ID"
        }
        require(settings.images.size <= 100) { "Asset sync accepts at most 100 approved images" }

        return object : AutomationJob<JobResult> {
            override val name = "asset-sync"

            override suspend fun execute(): JobResult = DynamoDbCarRepository.defaultClient().use { dynamo ->
                val requestGate = if (production) DynamoDbAssetRequestGate(dynamo, settings.referenceTable) else null
                when {
                    probe -> runProbe(settings, dynamo)
                    incremental -> collectQueuedPhotos(settings, dynamo, dynamoDbProperties.carsTable, checkNotNull(requestGate))
                    backfillId != null -> backfill(
                        settings,
                        dynamo,
                        dynamoDbProperties.carsTable,
                        backfillId,
                        if (shard != null) 25 else backfillLimit ?: 10,
                        includeInactive,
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
                    )
                    else -> archiveApprovedImages(settings, dynamo)
                }
            }
        }
    }

    private suspend fun collectQueuedPhotos(
        settings: AssetSyncSettings,
        dynamo: DynamoDbClient,
        carsTable: String,
        requestGate: DynamoDbAssetRequestGate,
    ): JobResult {
        val source = requireNotNull(settings.vehicleSource) { "Configure the approved bcar.asset.vehicle-source" }
        val reader = DynamoDbAssetVehicleReader(dynamo, carsTable)
        val queue = DynamoDbAssetPhotoQueue(dynamo, settings.referenceTable)
        return r2Client(settings.r2).use { s3 ->
            val approved = mutableSetOf<AssetSource>()
            val fetcher = HttpAssetImageFetcher(
                source.allowedImageHosts,
                { image, _ -> image in approved },
                upgradeHttp = true,
                requestGate = requestGate,
            )
            val references = DynamoDbAssetReferenceRepository(dynamo, settings.referenceTable)
            val archive = ArchiveAsset({ it in approved }, R2AssetArchiveStorage(s3, settings.r2.bucket), references)
            AssetIncrementalJob(queue, reader::findActiveByCarNumber) { vehicle, observedAt ->
                val requests = vehicle.imageRequests(source.baseUri).filter(fetcher::accepts)
                approved.clear()
                requests.mapTo(approved, AssetImageRequest::source)
                val collector = AssetBackfillJob(fetcher, archive, { requests }, references, Clock.fixed(observedAt, ZoneOffset.UTC))
                collector.execute(AssetBackfillPage(listOf(AssetBackfillRow(vehicle.carNumber, vehicle)), hasMore = false)) { _, _ -> }
            }.execute(limit = 20)
        }
    }

    private suspend fun backfill(
        settings: AssetSyncSettings,
        dynamo: DynamoDbClient,
        carsTable: String,
        runId: String,
        limit: Int,
        includeInactive: Boolean,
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
            val page = reader.backfillPage(null, limit, includeInactive, shard)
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
            includeInactive.toString(),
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
                    R2AssetArchiveStorage(s3, settings.r2.bucket),
                    references,
                )
                var cursor = after
                AssetBackfillJob(fetcher, archive, ::requestsFor, references).executePages(
                    readPage = {
                        reader.backfillPage(cursor, limit, includeInactive, shard).also { page ->
                            approved.clear()
                            page.rows
                                .mapNotNull { it.vehicle }
                                .flatMap(::requestsFor)
                                .mapTo(approved, AssetImageRequest::source)
                        }
                    },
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
    ): JobResult {
        val reader = DynamoDbAssetVehicleReader(dynamo, carsTable)
        val vehicle = requireNotNull(
            if (carNumber != null) reader.findByCarNumber(carNumber) else reader.findByListingId(checkNotNull(listingId)),
        ) { "No vehicle matched the asset selection" }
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
            R2AssetArchiveStorage(s3, settings.r2.bucket),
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
