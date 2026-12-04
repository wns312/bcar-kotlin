package jyk.bcar.configuration

import jyk.bcar.asset.ArchiveAsset
import jyk.bcar.asset.AssetImageFetcher
import jyk.bcar.asset.AssetImageRequest
import jyk.bcar.asset.AssetSource
import jyk.bcar.asset.AssetSyncJob
import jyk.bcar.asset.AssetType
import jyk.bcar.asset.DynamoDbAssetReferenceRepository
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

@Configuration(proxyBeanMethods = false)
@Profile("dev")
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
        val carNumber = args.assetIdentifier("car-number")
        val listingId = args.assetIdentifier("listing-id")
        require(listOf(probe, carNumber != null, listingId != null, settings.images.isNotEmpty()).count { it } == 1) {
            "Select exactly one input: --car-number, --listing-id, --asset-probe=true, or bcar.asset.images"
        }
        require(!dryRun || carNumber != null || listingId != null) { "--asset-dry-run requires a vehicle selector" }
        require(settings.images.size <= 100) { "Asset sync accepts at most 100 approved images" }

        return object : AutomationJob<JobResult> {
            override val name = "asset-sync"

            override suspend fun execute(): JobResult = DynamoDbCarRepository.defaultClient().use { dynamo ->
                when {
                    probe -> runProbe(settings, dynamo)
                    carNumber != null || listingId != null -> lookupAndArchive(
                        settings,
                        dynamo,
                        dynamoDbProperties.carsTable,
                        carNumber,
                        listingId,
                        dryRun,
                    )
                    else -> archiveApprovedImages(settings, dynamo)
                }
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
    ): JobResult {
        val reader = DynamoDbAssetVehicleReader(dynamo, carsTable)
        val vehicle = requireNotNull(
            if (carNumber != null) reader.findByCarNumber(carNumber) else reader.findByListingId(checkNotNull(listingId)),
        ) { "No vehicle matched the asset selection" }
        if (dryRun) return AssetLookupResult(vehicle.imageUrls.count(String::isNotBlank))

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
        )
        return archive(settings, dynamo, requests, fetcher)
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
    ): JobResult = r2Client(settings.r2).use { s3 ->
        val approved = requests.map(AssetImageRequest::source).toSet()
        val archive = ArchiveAsset(
            { it in approved },
            R2AssetArchiveStorage(s3, settings.r2.bucket),
            DynamoDbAssetReferenceRepository(dynamo, settings.referenceTable),
        )
        AssetSyncJob(requests, fetcher, archive).execute()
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
        count: Int,
    ) : JobResult {
        override val success = true
        override val message = "selected one vehicle with $count stored image URLs (dry run)"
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
