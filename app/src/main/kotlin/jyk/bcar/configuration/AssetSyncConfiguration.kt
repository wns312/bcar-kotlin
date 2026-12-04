package jyk.bcar.configuration

import jyk.bcar.asset.ArchiveAsset
import jyk.bcar.asset.AssetImageRequest
import jyk.bcar.asset.AssetSource
import jyk.bcar.asset.AssetSyncJob
import jyk.bcar.asset.AssetType
import jyk.bcar.asset.DynamoDbAssetReferenceRepository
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
import java.net.URI

@Configuration(proxyBeanMethods = false)
@Profile("dev")
@ConditionalOnProperty(name = ["job"], havingValue = "asset-sync")
class AssetSyncConfiguration {
    @Bean
    fun assetSyncJob(environment: Environment, args: ApplicationArguments): AutomationJob<JobResult> {
        val settings = Binder.get(environment).bind("bcar.asset", AssetSyncSettings::class.java).get()
        val probe = args.boolOption("asset-probe", default = false)
        require(if (probe) settings.images.isEmpty() else settings.images.size in 1..100) {
            "Asset sync requires 1 to 100 approved images, or --asset-probe=true with an empty input list"
        }
        val allowed = settings.images.associate { it.request.source to it.allowedUrls }
        require(allowed.size == settings.images.size) { "Duplicate asset input" }
        val hosts = allowed.values
            .flatten()
            .map { checkNotNull(it.host) }
            .toSet()

        return object : AutomationJob<JobResult> {
            override val name = "asset-sync"

            override suspend fun execute(): JobResult {
                val credentials = StaticCredentialsProvider.create(
                    AwsBasicCredentials.create(settings.r2.accessKeyId, settings.r2.secretAccessKey),
                )
                return R2AssetArchiveStorage.r2Client(settings.r2.endpoint, credentials).use { s3 ->
                    DynamoDbCarRepository.defaultClient().use { dynamo ->
                        val storage = R2AssetArchiveStorage(s3, settings.r2.bucket)
                        val references = DynamoDbAssetReferenceRepository(dynamo, settings.referenceTable)
                        if (probe) {
                            AssetSyncProbe(
                                s3,
                                settings.r2.bucket,
                                dynamo,
                                settings.referenceTable,
                                storage,
                                references,
                            ).execute()
                        } else {
                            val archive = ArchiveAsset({ it in allowed }, storage, references)
                            val fetcher = HttpAssetImageFetcher(hosts, { source, uri -> allowed[source]?.contains(uri) == true })
                            AssetSyncJob(settings.images.map { it.request }, fetcher, archive).execute()
                        }
                    }
                }
            }
        }
    }
}

internal class AssetSyncSettings(
    val referenceTable: String,
    val r2: AssetR2Settings,
    val images: List<ApprovedAssetImage> = emptyList(),
)

internal class AssetR2Settings(
    val endpoint: URI,
    val bucket: String,
    val accessKeyId: String,
    val secretAccessKey: String,
)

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
