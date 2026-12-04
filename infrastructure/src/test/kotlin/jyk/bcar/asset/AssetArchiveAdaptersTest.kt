package jyk.bcar.asset

import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import org.mockito.ArgumentMatchers.any
import org.mockito.Mockito.CALLS_REAL_METHODS
import org.mockito.Mockito.doAnswer
import org.mockito.Mockito.mock
import software.amazon.awssdk.core.sync.RequestBody
import software.amazon.awssdk.core.sync.ResponseTransformer
import software.amazon.awssdk.http.AbortableInputStream
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemRequest
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemResponse
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemResponse
import software.amazon.awssdk.services.dynamodb.model.ReturnValuesOnConditionCheckFailure
import software.amazon.awssdk.services.s3.S3Client
import software.amazon.awssdk.services.s3.model.GetObjectRequest
import software.amazon.awssdk.services.s3.model.GetObjectResponse
import software.amazon.awssdk.services.s3.model.HeadObjectRequest
import software.amazon.awssdk.services.s3.model.HeadObjectResponse
import software.amazon.awssdk.services.s3.model.PutObjectRequest
import software.amazon.awssdk.services.s3.model.PutObjectResponse
import software.amazon.awssdk.services.s3.model.S3Exception
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

class AssetArchiveAdaptersTest {
    private val source = AssetSource("source:listing", "/same-photo.png?token=%2F", AssetType.VEHICLE_IMAGE, 0)
    private val bytes = byteArrayOf(1, 2, 3)
    private val now = Instant.parse("2026-12-04T00:00:00Z")

    @Test
    fun `retry after DynamoDB failure reuses the R2 object and preserves the first saved timestamp`() = runTest {
        val objects = FakeR2()
        val references = FakeDynamoDb()
        val storage = R2AssetArchiveStorage(objects.client, "private-archive")
        val repository = DynamoDbAssetReferenceRepository(references.client, "asset-history")
        val first = ArchiveAsset({ true }, storage, repository, Clock.fixed(now, ZoneOffset.UTC))
        val later = ArchiveAsset({ true }, storage, repository, Clock.fixed(now.plusSeconds(60), ZoneOffset.UTC))

        references.failNextWrite = true
        assertFailsWith<IllegalStateException> { first.execute(source, bytes, "image/png") }
        assertEquals(1, objects.items.size)
        assertEquals(0, references.items.size)

        val saved = first.execute(source, bytes, "image/png")
        assertEquals(saved, later.execute(source, bytes, "image/png"))
        assertContentEquals(bytes, objects.items.getValue(saved.asset.objectKey).second)
        assertEquals(
            "Uonfc331cyb83SJZevsfrA==",
            objects.items
                .getValue(saved.asset.objectKey)
                .first
                .contentMD5(),
        )
        assertEquals(1, objects.items.size)
        assertEquals(1, references.items.size)

        later.execute(source.copy(order = 1), bytes, "image/png")
        later.execute(source.copy(listingId = "different:listing"), bytes, "image/png")
        later.execute(source, byteArrayOf(4, 5, 6), "image/png")
        assertEquals(2, objects.items.size)
        assertEquals(4, references.items.size)
    }

    @Test
    fun `existing R2 objects with conflicting metadata are never overwritten`() = runTest {
        val objects = FakeR2()
        val references = FakeDynamoDb()
        val archive = ArchiveAsset(
            { true },
            R2AssetArchiveStorage(objects.client, "private-archive"),
            DynamoDbAssetReferenceRepository(references.client, "asset-history"),
        )

        val saved = archive.execute(source, bytes, "image/png")
        assertFailsWith<IllegalStateException> {
            archive.execute(source.copy(order = 1), bytes, "image/jpeg")
        }

        assertEquals(
            "image/png",
            objects.items
                .getValue(saved.asset.objectKey)
                .first
                .contentType(),
        )
        assertEquals(1, references.items.size)
    }

    @Test
    fun `saved vehicle photo retains its raw URL and the first fetched URL`() = runTest {
        val objects = FakeR2()
        val references = FakeDynamoDb()
        val archive = ArchiveAsset(
            { true },
            R2AssetArchiveStorage(objects.client, "private-archive"),
            DynamoDbAssetReferenceRepository(references.client, "asset-history"),
        )
        val vehicle = source.copy(carNumber = "12가1234", sourceUrl = "http://images.example/photo.png")
        val firstUrl = "https://images.example/photo.png"

        val first = archive.execute(vehicle, bytes, "image/png", firstUrl)
        val retry = archive.execute(vehicle, bytes, "image/png", "https://cdn.example/photo.png")

        assertEquals(first, retry)
        val saved = references.items.values.single()
        assertEquals(vehicle.carNumber, saved.getValue("carNumber").s())
        assertEquals(vehicle.sourceUrl, saved.getValue("sourceUrl").s())
        assertEquals(firstUrl, saved.getValue("fetchedUrl").s())
    }

    @Test
    fun `exact shadow reads find the original bytes after a reversion and never borrow another photo`() = runTest {
        val objects = FakeR2()
        val references = FakeDynamoDb()
        val repository = DynamoDbAssetReferenceRepository(references.client, "asset-history")
        val storage = R2AssetArchiveStorage(objects.client, "private-archive")
        val vehicle = source.copy(carNumber = "12가1234")
        val saved = ArchiveAsset({ true }, storage, repository, Clock.fixed(now, ZoneOffset.UTC))
            .execute(vehicle, bytes, "image/png")
        assertEquals(
            "4e6de7b1a6b07ab4357c264678044f5d5c1f285058ff839de37cc4da24650458",
            references.items.keys
                .single()
                .second,
        )
        ArchiveAsset({ true }, storage, repository, Clock.fixed(now.plusSeconds(60), ZoneOffset.UTC))
            .execute(vehicle, byteArrayOf(4, 5, 6), "image/png")

        val version = AssetVersion(vehicle, saved.asset.sha256)
        references.retryRead = true
        val found = repository.findExact(
            listOf(
                version,
                version.copy(source = vehicle.copy(carNumber = "34나5678")),
                version.copy(source = vehicle.copy(listingId = "different:listing")),
                version.copy(source = vehicle.copy(order = 1)),
                version.copy(source = vehicle.copy(sourceUrl = "/different.png")),
            ),
        )
        assertEquals(mapOf(version to saved.asset), found)
        assertContentEquals(bytes, storage.read(saved.asset))
        assertEquals(ImageArchiveComparison(1, 0, 0), StoredCarImageProvider(repository, storage).compare(listOf(version)))

        val objectKey = saved.asset.objectKey
        objects.items[objectKey] = objects.items.getValue(objectKey).first to byteArrayOf(9, 9, 9)
        assertFailsWith<IllegalStateException> { storage.read(saved.asset) }
        objects.items.remove(objectKey)
        assertNull(storage.read(saved.asset))
        assertEquals(ImageArchiveComparison(0, 0, 1), StoredCarImageProvider(repository, storage).compare(listOf(version)))
    }

    private class FakeR2 {
        val client: S3Client = mock(S3Client::class.java, CALLS_REAL_METHODS)
        val items = mutableMapOf<String, Pair<PutObjectRequest, ByteArray>>()

        init {
            doAnswer {
                val request = it.getArgument<PutObjectRequest>(0)
                val payload = it.getArgument<RequestBody>(1).contentStreamProvider().newStream().use { body ->
                    body.readAllBytes()
                }
                assertEquals("private-archive", request.bucket())
                assertEquals("*", request.ifNoneMatch())
                if (items.putIfAbsent(request.key(), request to payload) != null) {
                    throw S3Exception.builder().statusCode(412).build()
                }
                PutObjectResponse.builder().build()
            }.`when`(client).putObject(any(PutObjectRequest::class.java), any(RequestBody::class.java))

            doAnswer {
                val request = it.getArgument<HeadObjectRequest>(0)
                val (stored, payload) = items.getValue(request.key())
                assertEquals("private-archive", request.bucket())
                HeadObjectResponse
                    .builder()
                    .metadata(stored.metadata())
                    .contentType(stored.contentType())
                    .contentLength(payload.size.toLong())
                    .build()
            }.`when`(client).headObject(any(HeadObjectRequest::class.java))

            doAnswer {
                val request = it.getArgument<GetObjectRequest>(0)
                val transformer = it.getArgument<ResponseTransformer<GetObjectResponse, ByteArray>>(1)
                val (stored, payload) = items[request.key()] ?: throw S3Exception.builder().statusCode(404).build()
                assertEquals("private-archive", request.bucket())
                val response = GetObjectResponse
                    .builder()
                    .metadata(stored.metadata())
                    .contentType(stored.contentType())
                    .contentLength(payload.size.toLong())
                    .build()
                AbortableInputStream.create(payload.inputStream()).use { input -> transformer.transform(response, input) }
            }.`when`(client).getObject(any(GetObjectRequest::class.java), any<ResponseTransformer<GetObjectResponse, ByteArray>>())
        }
    }

    private class FakeDynamoDb {
        val client: DynamoDbClient = mock(DynamoDbClient::class.java, CALLS_REAL_METHODS)
        val items = mutableMapOf<Pair<String, String>, Map<String, AttributeValue>>()
        var failNextWrite = false
        var retryRead = false

        init {
            doAnswer {
                val request = it.getArgument<PutItemRequest>(0)
                assertEquals("asset-history", request.tableName())
                assertEquals("attribute_not_exists(referenceId)", request.conditionExpression())
                assertEquals(ReturnValuesOnConditionCheckFailure.ALL_OLD, request.returnValuesOnConditionCheckFailure())
                if (failNextWrite) {
                    failNextWrite = false
                    error("Simulated DynamoDB failure")
                }
                val item = request.item()
                val key = item.getValue("listingId").s() to item.getValue("referenceId").s()
                val existing = items.putIfAbsent(key, item)
                if (existing != null) throw ConditionalCheckFailedException.builder().item(existing).build()
                PutItemResponse.builder().build()
            }.`when`(client).putItem(any(PutItemRequest::class.java))

            doAnswer {
                val request = it.getArgument<BatchGetItemRequest>(0)
                val wanted = request.requestItems().getValue("asset-history")
                assertEquals(true, wanted.consistentRead())
                if (retryRead) {
                    retryRead = false
                    BatchGetItemResponse.builder().unprocessedKeys(request.requestItems()).build()
                } else {
                    val result = wanted.keys().mapNotNull { item ->
                        items[item.getValue("listingId").s() to item.getValue("referenceId").s()]
                    }
                    BatchGetItemResponse.builder().responses(mapOf("asset-history" to result)).build()
                }
            }.`when`(client).batchGetItem(any(BatchGetItemRequest::class.java))
        }
    }
}
