package jyk.bcar.asset

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.slf4j.LoggerFactory
import software.amazon.awssdk.auth.credentials.AwsCredentialsProvider
import software.amazon.awssdk.core.checksums.RequestChecksumCalculation
import software.amazon.awssdk.core.sync.RequestBody
import software.amazon.awssdk.core.sync.ResponseTransformer
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.s3.S3Client
import software.amazon.awssdk.services.s3.model.GetObjectRequest
import software.amazon.awssdk.services.s3.model.S3Exception
import java.net.URI
import java.security.MessageDigest
import java.time.Duration
import java.util.Base64

/** The caller supplies a private R2 bucket and owns the lifetime of the client. */
class R2AssetArchiveStorage(
    private val client: S3Client,
    private val bucket: String,
    private val encodeThumbnail: ((ByteArray) -> ByteArray)? = null,
) : AssetArchiveStorage,
    AssetObjectReader {
    override suspend fun putIfAbsent(asset: ArchivedAsset, bytes: ByteArray): Unit = withContext(Dispatchers.IO) {
        require(bytes.size.toLong() == asset.sizeBytes)
        val contentMd5 = Base64.getEncoder().encodeToString(MessageDigest.getInstance("MD5").digest(bytes))
        val created = try {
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
            true
        } catch (ex: S3Exception) {
            if (ex.statusCode() != 412) throw ex
            val existing = client.headObject { it.bucket(bucket).key(asset.objectKey) }
            check(
                existing.contentLength() == asset.sizeBytes &&
                    existing.contentType() == asset.contentType &&
                    existing.metadata()["sha256"] == asset.sha256,
            ) { "Existing archive object metadata conflicts with the requested asset" }
            false
        }
        if (encodeThumbnail != null && valid(asset, inspection = false)) {
            try {
                storeThumbnail(asset.sha256, created) { encodeThumbnail.invoke(bytes) }
            } catch (ex: CancellationException) {
                throw ex
            } catch (ex: Exception) {
                // The original and its reference must survive a derivative failure.
                logger.warn("Vehicle thumbnail deferred to publication ({})", ex.javaClass.simpleName)
            }
        }
    }

    private fun storeThumbnail(source: String, created: Boolean, encode: () -> ByteArray) {
        val key = "assets/thumbnails/cards-v1/${source.take(2)}/$source.webp"
        if (!created) {
            try {
                val existing = client.headObject {
                    it.bucket(bucket).key(key).overrideConfiguration { config -> config.apiCallTimeout(Duration.ofSeconds(4)) }
                }
                check(existing.metadata()["source-sha256"] == source && existing.contentType() == "image/webp")
                return
            } catch (ex: S3Exception) {
                if (ex.statusCode() != 404) throw ex
            }
        }
        val thumbnail = encode()
        check(thumbnail.size in 1..MAX_CARD_BYTES)
        val md5 = Base64.getEncoder().encodeToString(MessageDigest.getInstance("MD5").digest(thumbnail))
        try {
            client.putObject(
                {
                    it
                        .bucket(bucket)
                        .key(key)
                        .ifNoneMatch("*")
                        .contentType("image/webp")
                        .contentMD5(md5)
                        .metadata(mapOf("source-sha256" to source, "sha256" to sha256Hex(thumbnail)))
                        .overrideConfiguration { config -> config.apiCallTimeout(Duration.ofSeconds(5)) }
                },
                RequestBody.fromBytes(thumbnail),
            )
        } catch (ex: S3Exception) {
            if (ex.statusCode() != 412) throw ex // Another collector created it first.
        }
    }

    suspend fun hasPhoto(asset: ArchivedAsset): Boolean = withContext(Dispatchers.IO) {
        if (!valid(asset, inspection = false)) return@withContext false
        try {
            val response = client.headObject {
                it
                    .bucket(bucket)
                    .key(asset.objectKey)
                    .overrideConfiguration { config -> config.apiCallTimeout(Duration.ofSeconds(4)) }
            }
            response.contentLength() == asset.sizeBytes &&
                response.contentType() == asset.contentType &&
                response.metadata()["sha256"] == asset.sha256
        } catch (ex: S3Exception) {
            if (ex.statusCode() == 404) false else throw ex
        }
    }

    override suspend fun read(asset: ArchivedAsset): ByteArray? = readVerified(asset, inspection = false)

    suspend fun readInspection(asset: ArchivedAsset): ByteArray? = readVerified(asset, inspection = true)

    private fun valid(asset: ArchivedAsset, inspection: Boolean): Boolean {
        val prefix = if (inspection) "inspection/sha256" else "assets/sha256"
        val contentTypes = if (inspection) INSPECTION_TYPES else IMAGE_TYPES
        return asset.sizeBytes in 1..(if (inspection) 32L else 10L) * 1024 * 1024 &&
            asset.sha256.matches(Regex("[a-f0-9]{64}")) &&
            asset.objectKey == "$prefix/${asset.sha256.take(2)}/${asset.sha256}" &&
            asset.contentType in contentTypes
    }

    private suspend fun readVerified(asset: ArchivedAsset, inspection: Boolean): ByteArray? = withContext(Dispatchers.IO) {
        require(valid(asset, inspection)) { "Invalid archive reference" }
        val request = GetObjectRequest
            .builder()
            .bucket(bucket)
            .key(asset.objectKey)
            .overrideConfiguration {
                if (!inspection) it.apiCallTimeout(Duration.ofSeconds(2)).apiCallAttemptTimeout(Duration.ofSeconds(1))
            }.build()
        try {
            client.getObject(
                request,
                ResponseTransformer { response, input ->
                    if (response.contentLength() != asset.sizeBytes ||
                        response.contentType() != asset.contentType ||
                        response.metadata()["sha256"] != asset.sha256
                    ) {
                        input.abort()
                        error("Archived image metadata differs from its reference")
                    }
                    val bytes = input.readNBytes(asset.sizeBytes.toInt() + 1)
                    if (bytes.size.toLong() != asset.sizeBytes || sha256Hex(bytes) != asset.sha256) {
                        input.abort()
                        error("Archived image bytes differ from its reference")
                    }
                    bytes
                },
            )
        } catch (ex: S3Exception) {
            if (ex.statusCode() == 404) null else throw ex
        }
    }

    companion object {
        private val logger = LoggerFactory.getLogger(R2AssetArchiveStorage::class.java)

        fun forPhotos(client: S3Client, bucket: String) = R2AssetArchiveStorage(client, bucket, ::encodeCardThumbnail)

        private val IMAGE_TYPES = setOf("image/jpeg", "image/png")
        private val INSPECTION_TYPES = IMAGE_TYPES + setOf("text/html", "application/xhtml+xml", "application/pdf", "application/zip")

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
