package jyk.bcar.configuration

import jyk.bcar.asset.ArchiveAsset
import jyk.bcar.asset.AssetArchiveStorage
import jyk.bcar.asset.AssetImageRequest
import jyk.bcar.asset.AssetReferenceRepository
import jyk.bcar.asset.AssetSource
import jyk.bcar.asset.AssetSyncJob
import jyk.bcar.asset.AssetSyncResult
import jyk.bcar.asset.AssetType
import jyk.bcar.asset.FetchedAssetImage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import org.slf4j.LoggerFactory
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.s3.S3Client
import software.amazon.awssdk.services.s3.model.S3Exception
import java.awt.image.BufferedImage
import java.io.ByteArrayOutputStream
import java.net.URI
import java.security.MessageDigest
import java.util.HexFormat
import java.util.UUID
import javax.imageio.ImageIO

/** Dev-only smoke run of the archive and reference adapters using a generated image. */
internal class AssetSyncProbe(
    private val s3: S3Client,
    private val bucket: String,
    private val dynamo: DynamoDbClient,
    private val table: String,
    storage: AssetArchiveStorage,
    references: AssetReferenceRepository,
) {
    private val id = UUID.randomUUID().toString()
    private val source = AssetSource("asset-probe:$id", "https://probe.invalid/$id.png", AssetType.VEHICLE_IMAGE, 0)
    private val bytes = createImage()
    private val hash = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))
    private val key = "$PREFIX/${hash.take(2)}/$hash"
    private val job = AssetSyncJob(
        listOf(AssetImageRequest(source, URI("https://probe.invalid/"))),
        { _, _ -> FetchedAssetImage(bytes, "image/png") },
        ArchiveAsset({ it == source }, storage, references, keyPrefix = PREFIX),
    )

    suspend fun execute(): AssetSyncResult {
        try {
            val first = job.execute()
            check(first.success) { first.message }
            val saved = readReferences().single()
            check(saved.getValue("objectKey").s() == key && saved.getValue("sha256").s() == hash)
            val second = job.execute()
            check(second.success) { second.message }
            check(readReferences().single() == saved) { "Probe retry changed the asset reference" }
            withContext(Dispatchers.IO) {
                val objectBytes = s3.getObjectAsBytes { it.bucket(bucket).key(key) }
                check(objectBytes.asByteArray().contentEquals(bytes)) { "Probe object bytes did not match" }
            }
            return second
        } finally {
            cleanup()
        }
    }

    private suspend fun readReferences() = withContext(Dispatchers.IO) {
        dynamo
            .query {
                it
                    .tableName(table)
                    .consistentRead(true)
                    .keyConditionExpression("listingId = :id")
                    .expressionAttributeValues(mapOf(":id" to AttributeValue.fromS(source.listingId)))
            }.items()
    }

    private suspend fun cleanup() = withContext(NonCancellable + Dispatchers.IO) {
        for (item in readReferences()) {
            dynamo.deleteItem { it.tableName(table).key(item.filterKeys { key -> key == "listingId" || key == "referenceId" }) }
        }
        s3.deleteObject { it.bucket(bucket).key(key) }
        check(readReferences().isEmpty()) { "Probe reference cleanup failed" }
        try {
            s3.headObject { it.bucket(bucket).key(key) }
            error("Probe object cleanup failed")
        } catch (ex: S3Exception) {
            if (ex.statusCode() != 404) throw ex
        }
        logger.info("Asset archive probe cleaned up its object and reference")
    }

    private fun createImage(): ByteArray {
        val pixels = id.encodeToByteArray()
        val image = BufferedImage(pixels.size, 1, BufferedImage.TYPE_INT_RGB)
        pixels.forEachIndexed { index, pixel -> image.setRGB(index, 0, pixel.toInt()) }
        return ByteArrayOutputStream()
            .apply {
                check(ImageIO.write(image, "png", this))
            }.toByteArray()
    }

    private companion object {
        const val PREFIX = "probes/sha256"
        val logger = LoggerFactory.getLogger(AssetSyncProbe::class.java)
    }
}
