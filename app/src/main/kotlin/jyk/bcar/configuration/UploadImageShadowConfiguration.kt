package jyk.bcar.configuration

import jyk.bcar.asset.ArchiveFirstCarImageProvider
import jyk.bcar.asset.CarImageProvider
import jyk.bcar.asset.DynamoDbAssetReferenceRepository
import jyk.bcar.asset.R2AssetArchiveStorage
import jyk.bcar.asset.ShadowCarImageProvider
import jyk.bcar.asset.SourceCarImageProvider
import jyk.bcar.asset.StoredCarImageProvider
import jyk.bcar.repository.DynamoDbCarRepository
import org.springframework.beans.factory.annotation.Qualifier
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.boot.context.properties.bind.Binder
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.context.annotation.Primary
import org.springframework.core.env.Environment
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.s3.S3Client

@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty(prefix = "upload.image-shadow", name = ["enabled"], havingValue = "true")
internal class UploadImageShadowConfiguration {
    @Bean
    fun uploadImageShadowSettings(environment: Environment): UploadImageShadowSettings =
        Binder.get(environment).bind("upload.image-shadow", UploadImageShadowSettings::class.java).get()

    @Bean(destroyMethod = "close", defaultCandidate = false)
    fun uploadImageShadowDynamo(): DynamoDbClient = DynamoDbCarRepository.defaultClient()

    @Bean(destroyMethod = "close", defaultCandidate = false)
    fun uploadImageShadowR2(settings: UploadImageShadowSettings): S3Client = R2AssetArchiveStorage.r2Client(
        settings.r2.endpoint,
        StaticCredentialsProvider.create(AwsBasicCredentials.create(settings.r2.accessKeyId, settings.r2.secretAccessKey)),
    )

    @Bean
    @Primary
    fun uploadImageShadowProvider(
        source: SourceCarImageProvider,
        settings: UploadImageShadowSettings,
        @Qualifier("uploadImageShadowDynamo") dynamo: DynamoDbClient,
        @Qualifier("uploadImageShadowR2") r2: S3Client,
    ): CarImageProvider {
        val references = DynamoDbAssetReferenceRepository(dynamo, settings.referenceTable)
        val stored = StoredCarImageProvider(references, R2AssetArchiveStorage(r2, settings.r2.bucket))
        return if (settings.preferArchive || settings.archivePreview) {
            ArchiveFirstCarImageProvider(
                source,
                references,
                stored,
                requireArchive = settings.archivePreview,
            )
        } else {
            ShadowCarImageProvider(source, stored)
        }
    }
}

internal class UploadImageShadowSettings(
    val referenceTable: String,
    val r2: AssetR2Settings,
    val preferArchive: Boolean = false,
    val archivePreview: Boolean = false,
)
