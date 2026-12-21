package jyk.bcar.repository

import jyk.bcar.configuration.DynamoDbProperties
import jyk.bcar.domain.Car
import jyk.bcar.domain.UploadStatus
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import software.amazon.awssdk.core.exception.Crc32MismatchException
import software.amazon.awssdk.core.exception.SdkClientException
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemResponse
import software.amazon.awssdk.services.dynamodb.model.ScanRequest
import software.amazon.awssdk.services.dynamodb.model.ScanResponse
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemResponse
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

internal fun sampleDraft(id: String) = Car(id, "model", "company", "listing$id", "agency", "seller", "phone", 1000)

class DynamoDbDraftReconcilerTest {
    private val old = sampleDraft("one")
    private val fresh = old.copy(price = 1200)
    private val snapshot = mapOf("one" to fresh)
    private val cursor = mapOf("carNumber" to AttributeValue.fromS("one"))
    private val first = ScanResponse
        .builder()
        .items(carToItem(old))
        .lastEvaluatedKey(cursor)
        .build()
    private val end = ScanResponse.builder().build()
    private val mismatch = Crc32MismatchException.builder().message("checksum").build()

    @Test
    fun noWritesForDamagedKeysOrMassDisappearanceOrReplacedSourceIds() = runTest {
        val all = (1..100).map { sampleDraft("old$it") }
        val client = FakeClient { ScanResponse.builder().items(all.map(::carToItem)).build() }
        val repo = DynamoDbDraftReconciler(client, "cars")
        assertFailsWith<IllegalArgumentException> { repo.reconcile(mapOf("11�0000" to sampleDraft("11�0000"))) }
        assertFailsWith<IllegalStateException> { repo.reconcile(mapOf("new" to sampleDraft("new"))) }
        assertFailsWith<IllegalStateException> { repo.reconcile(all.map { it.copy(detailPageNum = "other") }.associateBy { it.carNumber }) }
        assertTrue(client.updates.isEmpty() && client.inserts.isEmpty())
    }

    @Test
    fun resumedRepairCountsAnAlreadyRestoredPairOnlyOnce() = runTest {
        val car = sampleDraft("12가3456").copy(detailPageNum = "12345678")
        val broken = car.copy(carNumber = String(car.carNumber.toByteArray(), charset("EUC-KR")))
        val client = FakeClient { ScanResponse.builder().items(carToItem(car), carToItem(broken)).build() }
        val repair = DynamoDbDraftReconciler(client, "cars", repairEncoding = true)
        assertEquals(1, repair.reconcile(mapOf(car.carNumber to car)))
        assertEquals(
            broken.carNumber,
            client.updates
                .single()
                .key()
                .getValue("carNumber")
                .s(),
        )
    }

    @Test
    fun repairCannotUseDigitsOrIdAlone() = runTest {
        val car = sampleDraft("12가3456").copy(detailPageNum = "12345678", isActive = false)
        val corrupted = car.copy(isActive = true, carNumber = String(car.carNumber.toByteArray(), charset("EUC-KR")))
        for (row in listOf(
            car.copy(agency = "unexpected"),
            car.copy(title = "different"),
            car.copy(detailPageNum = "3"),
            car.copy(carNumber = "12나3456"),
        )) {
            val client = FakeClient { ScanResponse.builder().items(carToItem(car), carToItem(corrupted)).build() }
            assertFailsWith<IllegalStateException> {
                DynamoDbDraftReconciler(client, "cars", repairEncoding = true).reconcile(mapOf(row.carNumber to row.copy(isActive = true)))
            }
            assertTrue(client.updates.isEmpty() && client.inserts.isEmpty())
        }
    }

    @Test
    fun retriesSameCursorAndSkipsEmptyAndMetadataPages() = runTest {
        val client = FakeClient { index ->
            when (index) {
                0 -> first
                1 -> throw mismatch
                2 -> throw SdkClientException.create("wrapped", mismatch)
                3 -> ScanResponse.builder().lastEvaluatedKey(mapOf("carNumber" to AttributeValue.fromS("two"))).build()
                else -> ScanResponse.builder().items(mapOf("carNumber" to AttributeValue.fromS("_control"))).build()
            }
        }
        assertEquals(1, DynamoDbDraftReconciler(client, "cars").reconcile(snapshot))
        assertEquals(5, client.scans.size)
        assertEquals(cursor, client.scans[1].exclusiveStartKey())
        assertEquals(
            1,
            client.scans
                .subList(1, 4)
                .distinct()
                .size,
        )
        assertTrue(
            "detail" !in client.scans
                .first()
                .expressionAttributeNames()
                .values,
        )
        assertEquals("SET #price = :new_price", client.updates.single().updateExpression())
        assertTrue(client.inserts.isEmpty())
    }

    @Test
    fun activeScanRetainsFilterAndSegmentAcrossEmptyAndRetriedPages() = runTest {
        val client = FakeClient {
            when (it) {
                0 -> ScanResponse.builder().lastEvaluatedKey(cursor).build()
                1 -> throw SdkClientException.create("wrapped", mismatch)
                else -> ScanResponse.builder().items(carToItem(old)).build()
            }
        }
        val repository = DynamoDbCarRepository(DynamoDbProperties("cars"), client)
        assertEquals(listOf(old), repository.findActive(2, 7))
        assertEquals(3, client.scans.size)
        assertEquals(client.scans[1], client.scans[2])
        assertEquals(cursor, client.scans.last().exclusiveStartKey())
        for (request in client.scans) {
            assertEquals("isActive = :active", request.filterExpression())
            assertEquals(true, request.expressionAttributeValues().getValue(":active").bool())
            assertEquals(2, request.segment())
            assertEquals(7, request.totalSegments())
        }
    }

    @Test
    fun incompleteScanCannotWriteEvenPreviouslyPlannedChanges() = runTest {
        for (failure in listOf(mismatch, SdkClientException.create("access denied"), CancellationException())) {
            val client = FakeClient { if (it == 0) first else throw failure }
            val actual = assertFailsWith<Exception> { DynamoDbDraftReconciler(client, "cars").reconcile(snapshot) }
            assertEquals(failure, actual)
            assertEquals(if (failure == mismatch) 4 else 2, client.scans.size)
            assertTrue(client.inserts.isEmpty() && client.updates.isEmpty())
        }
    }

    @Test
    fun recomputesRemovalOnceIfUploadFinishedDuringScan() = runTest {
        val client = FakeClient { if (it == 0) first else end }
        client.current = old.copy(uploadStatus = UploadStatus.UPLOADED)
        client.failWrites = 1
        DynamoDbDraftReconciler(client, "cars").reconcile(mapOf("new" to sampleDraft("new")))
        assertEquals("attribute_not_exists(carNumber)", client.inserts.single().conditionExpression())
        assertEquals(2, client.updates.size)
        assertEquals(
            "NEEDS_REMOVAL",
            client.updates
                .last()
                .expressionAttributeValues()
                .getValue(":new_uploadStatus")
                .s(),
        )
        assertTrue(client.reads.single().consistentRead())
    }

    @Test
    fun acceptsAppliedUpdateAndRejectsConflictingListing() = runTest {
        for (current in listOf(fresh, old.copy(detailPageNum = "different"))) {
            val client = FakeClient { if (it == 0) first else end }
            client.failWrites = 1
            client.current = current
            val reconciler = DynamoDbDraftReconciler(client, "cars")
            if (current == fresh) {
                reconciler.reconcile(snapshot)
            } else {
                assertFailsWith<ConditionalCheckFailedException> { reconciler.reconcile(snapshot) }
            }
            assertEquals(1, client.updates.size)
            assertEquals(1, client.reads.size)
        }
    }

    private class FakeClient(
        private val page: (Int) -> ScanResponse,
    ) : DynamoDbClient {
        val scans = mutableListOf<ScanRequest>()
        val updates = mutableListOf<UpdateItemRequest>()
        val inserts = mutableListOf<PutItemRequest>()
        val reads = mutableListOf<GetItemRequest>()
        var current: Car? = null
        var failWrites = 0

        override fun serviceName() = "dynamodb"

        override fun close() = Unit

        override fun scan(request: ScanRequest): ScanResponse {
            scans += request
            return page(scans.lastIndex)
        }

        override fun putItem(request: PutItemRequest): PutItemResponse {
            inserts += request
            return PutItemResponse.builder().build()
        }

        override fun updateItem(request: UpdateItemRequest): UpdateItemResponse {
            updates += request
            if (updates.size <= failWrites) throw ConditionalCheckFailedException.builder().message("changed").build()
            return UpdateItemResponse.builder().build()
        }

        override fun getItem(request: GetItemRequest): GetItemResponse {
            reads += request
            return GetItemResponse.builder().item(carToItem(checkNotNull(current))).build()
        }
    }
}
