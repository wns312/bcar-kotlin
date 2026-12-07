package jyk.bcar.asset

import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import org.mockito.ArgumentMatchers.any
import org.mockito.Mockito.CALLS_REAL_METHODS
import org.mockito.Mockito.doAnswer
import org.mockito.Mockito.mock
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse
import software.amazon.awssdk.services.dynamodb.model.ScanRequest
import software.amazon.awssdk.services.dynamodb.model.ScanResponse
import java.net.URI
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class DynamoDbAssetVehicleReaderTest {
    private val client = mock(DynamoDbClient::class.java, CALLS_REAL_METHODS)
    private val reader = DynamoDbAssetVehicleReader(client, "cars")

    @Test
    fun bothSelectorsUseTheCurrentListingAndKeepStoredPhotoOrder() = runTest {
        val photos = listOf("http://images.example/first.jpg", "", "/third.jpg")
        stubCars(
            mapOf(
                "stale-index-result" to car("456", emptyList()),
                "12가1234" to car("123", photos),
            ),
        )
        stubIndex("stale-index-result", "12가1234")

        val byNumber = checkNotNull(reader.findByCarNumber("12가1234"))
        val byListing = checkNotNull(reader.findByListingId("123"))
        assertEquals(byNumber, byListing)
        val inputs = byListing.imageRequests(URI("https://source.example/cars/detail"))
        assertEquals(listOf(0, 2), inputs.map { it.source.order })
        assertEquals(listOf(photos[0], photos[2]), inputs.map { it.source.sourceUrl })
        assertTrue(inputs.all { it.source.listingId == "thebestcar:123" && it.source.carNumber == "12가1234" })
    }

    @Test
    fun aDuplicateListingIdAcrossIndexPagesRequiresAnExactCarNumber() = runTest {
        stubCars(mapOf("plate-a" to car("123", emptyList()), "plate-b" to car("123", emptyList())))
        stubIndex("plate-a", "plate-b")

        assertFailsWith<IllegalStateException> { reader.findByListingId("123") }
        assertEquals("plate-a", reader.findByCarNumber("plate-a")?.carNumber)
    }

    @Test
    fun queuedPhotoCollectionOnlyReadsVehiclesThatAreStillActive() = runTest {
        stubCars(
            mapOf(
                "active" to (car("123", listOf("/a.jpg")) + ("isActive" to AttributeValue.fromBool(true))),
                "inactive" to (car("456", listOf("/b.jpg")) + ("isActive" to AttributeValue.fromBool(false))),
            ),
            activeOnly = true,
        )

        assertEquals(AssetVehicle("active", "123", listOf("/a.jpg")), reader.findActiveByCarNumber("active"))
        assertEquals(null, reader.findActiveByCarNumber("inactive"))
    }

    @Test
    fun backfillKeepsCursorsForSkippedRowsAndOnlyIncludesInactiveWhenRequested() = runTest {
        doAnswer {
            val request = it.getArgument<ScanRequest>(0)
            assertEquals("cars", request.tableName())
            assertEquals(key("previous"), request.exclusiveStartKey())
            assertEquals(2, request.limit())
            assertTrue(request.consistentRead())
            ScanResponse
                .builder()
                .items(
                    car("123", listOf("/a.jpg")) + key("a") + ("isActive" to AttributeValue.fromBool(false)),
                    key("_lock") + ("isActive" to AttributeValue.fromBool(true)),
                ).lastEvaluatedKey(key("_lock"))
                .build()
        }.`when`(client).scan(any(ScanRequest::class.java))

        val activeOnly = reader.backfillPage("previous", 2, includeInactive = false)
        val all = reader.backfillPage("previous", 2, includeInactive = true)
        assertEquals(listOf("a", "_lock"), activeOnly.rows.map(AssetBackfillRow::carNumber))
        assertTrue(activeOnly.rows.all { it.vehicle == null })
        assertEquals(AssetVehicle("a", "123", listOf("/a.jpg")), all.rows.first().vehicle)
        assertEquals(null, all.rows.last().vehicle)
        assertTrue(all.hasMore)
    }

    @Test
    fun shardScanReusesTheCursorWithinItsOwnSegment() = runTest {
        doAnswer {
            val request = it.getArgument<ScanRequest>(0)
            assertEquals(17, request.segment())
            assertEquals(1000, request.totalSegments())
            assertEquals(key("previous"), request.exclusiveStartKey())
            ScanResponse.builder().build()
        }.`when`(client).scan(any(ScanRequest::class.java))

        assertEquals(AssetBackfillPage(emptyList(), hasMore = false), reader.backfillPage("previous", 25, false, shard = 17))
    }

    private fun stubCars(cars: Map<String, Map<String, AttributeValue>>, activeOnly: Boolean = false) {
        doAnswer {
            val request = it.getArgument<GetItemRequest>(0)
            assertEquals("cars", request.tableName())
            assertTrue(request.consistentRead())
            val projection = "carNumber, detailPageNum, detail.images, detail.carCheckSrc"
            assertEquals(if (activeOnly) "$projection, isActive" else projection, request.projectionExpression())
            val carNumber = request.key().getValue("carNumber").s()
            GetItemResponse.builder().item(cars[carNumber].orEmpty()).build()
        }.`when`(client).getItem(any(GetItemRequest::class.java))
    }

    private fun stubIndex(first: String, second: String) {
        doAnswer {
            val request = it.getArgument<QueryRequest>(0)
            assertEquals("cars", request.tableName())
            assertEquals("detailPageNum-index", request.indexName())
            assertEquals("123", request.expressionAttributeValues().getValue(":listing").s())
            assertEquals("carNumber", request.projectionExpression())
            val response = QueryResponse.builder()
            if (request.exclusiveStartKey().isEmpty()) {
                response.items(key(first)).lastEvaluatedKey(key(first))
            } else {
                assertEquals(key(first), request.exclusiveStartKey())
                response.items(key(second))
            }
            response.build()
        }.`when`(client).query(any(QueryRequest::class.java))
    }

    private fun key(carNumber: String) = mapOf("carNumber" to AttributeValue.fromS(carNumber))

    private fun car(listingId: String, urls: List<String>) = mapOf(
        "detailPageNum" to AttributeValue.fromS(listingId),
        "detail" to AttributeValue.fromM(mapOf("images" to AttributeValue.fromL(urls.map(AttributeValue::fromS)))),
    )
}
