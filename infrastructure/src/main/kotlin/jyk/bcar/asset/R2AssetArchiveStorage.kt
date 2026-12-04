package jyk.bcar.asset

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.auth.credentials.AwsCredentialsProvider
import software.amazon.awssdk.core.checksums.RequestChecksumCalculation
import software.amazon.awssdk.core.sync.RequestBody
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.s3.S3Client
import software.amazon.awssdk.services.s3.model.S3Exception
import java.net.URI
import java.security.MessageDigest
import java.time.Duration
import java.util.Base64

/** The caller supplies a private R2 bucket and owns the lifetime of the client. */
class R2AssetArchiveStorage(
    private val client: S3Client,
    private val bucket: String,
) : AssetArchiveStorage {
    override suspend fun putIfAbsent(asset: ArchivedAsset, bytes: ByteArray): Unit = withContext(Dispatchers.IO) {
        require(bytes.size.toLong() == asset.sizeBytes)
        val contentMd5 = Base64.getEncoder().encodeToString(MessageDigest.getInstance("MD5").digest(bytes))
        try {
            client.putObject(
                {
                    it
                        .bucket(bucket)
                        .key(asset.objectKey)
                        .ifNoneMatch("*")
                        .contentType(asset.contentType)
                        .contentMD5(contentMd5)
                        .metadata(mapOf("sha256" to asset.sha256))
                },
                RequestBody.fromBytes(bytes),
            )
        } catch (ex: S3Exception) {
            if (ex.statusCode() != 412) throw ex
            val existing = client.headObject { it.bucket(bucket).key(asset.objectKey) }
            check(
                existing.contentLength() == asset.sizeBytes &&
                    existing.contentType() == asset.contentType &&
                    existing.metadata()["sha256"] == asset.sha256,
            ) { "Existing archive object metadata conflicts with the requested asset" }
        }
    }

    companion object {
        fun r2Client(endpoint: URI, credentials: AwsCredentialsProvider): S3Client {
            require(endpoint.scheme == "https" && endpoint.host != null && endpoint.rawUserInfo == null) {
                "R2 endpoint must use HTTPS"
            }
            return S3Client
                .builder()
                .endpointOverride(endpoint)
                .region(Region.of("auto"))
                .credentialsProvider(credentials)
                .forcePathStyle(true)
                .requestChecksumCalculation(RequestChecksumCalculation.WHEN_REQUIRED)
                .overrideConfiguration {
                    it.apiCallTimeout(Duration.ofSeconds(45)).apiCallAttemptTimeout(Duration.ofSeconds(15))
                }.build()
        }
    }
}
