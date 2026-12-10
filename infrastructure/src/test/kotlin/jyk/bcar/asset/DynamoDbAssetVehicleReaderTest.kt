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
                "12가1234" to car("123", photos, detailSourceKey = "carmodoo:gyeonggicar"),
            ),
        )
        stubIndex("stale-index-result", "12가1234")

        val byNumber = checkNotNull(reader.findActiveByCarNumber("12가1234"))
        val byListing = checkNotNull(reader.findActiveByListingId("123"))
        assertEquals(byNumber, byListing)
        assertEquals("carmodoo:gyeonggicar", byListing.collectionSourceKey)
        val inputs = byListing.imageRequests(URI("https://source.example/cars/detail"))
        assertEquals(listOf(0, 2), inputs.map { it.source.order })
        assertEquals(listOf(photos[0], photos[2]), inputs.map { it.source.sourceUrl })
        assertTrue(inputs.all { it.source.listingId == "thebestcar:123" && it.source.carNumber == "12가1234" })
    }

    @Test
    fun aDuplicateListingIdAcrossIndexPagesRequiresAnExactCarNumber() = runTest {
        stubCars(mapOf("plate-a" to car("123", emptyList()), "plate-b" to car("123", emptyList())))
        stubIndex("plate-a", "plate-b")

        assertFailsWith<IllegalStateException> { reader.findActiveByListingId("123") }
        assertEquals("plate-a", reader.findActiveByCarNumber("plate-a")?.carNumber)
    }

    @Test
    fun bothSelectorsRejectInactiveVehiclesAndIgnoreAnInactiveListingMatch() = runTest {
        stubCars(
            mapOf(
                "active" to car("123", listOf("/a.jpg")),
                "inactive" to car("123", listOf("/b.jpg"), active = false),
                "unknown" to (car("123", listOf("/c.jpg")) - "isActive"),
            ),
        )
        stubIndex("inactive", "active")

        assertEquals(AssetVehicle("active", "123", listOf("/a.jpg")), reader.findActiveByCarNumber("active"))
        assertEquals(AssetVehicle("active", "123", listOf("/a.jpg")), reader.findActiveByListingId("123"))
        assertEquals(null, reader.findActiveByCarNumber("inactive"))
        assertEquals(null, reader.findActiveByCarNumber("unknown"))
    }

    @Test
    fun backfillKeepsCursorsForSkippedRowsAndOnlyIncludesActiveVehicles() = runTest {
        doAnswer {
            val request = it.getArgument<ScanRequest>(0)
            assertEquals("cars", request.tableName())
            assertEquals(key("previous"), request.exclusiveStartKey())
            assertEquals(4, request.limit())
            assertTrue(request.consistentRead())
            ScanResponse
                .builder()
                .items(
                    car("123", listOf("/a.jpg"), active = false) + key("a"),
                    (car("456", listOf("/b.jpg")) - "isActive") + key("b"),
                    car("678", emptyList()) + key("_lock"),
                    car("789", listOf("/c.jpg")) + key("c"),
                ).lastEvaluatedKey(key("c"))
                .build()
        }.`when`(client).scan(any(ScanRequest::class.java))

        val page = reader.backfillPage("previous", 4)
        assertEquals(listOf("a", "b", "_lock", "c"), page.rows.map(AssetBackfillRow::carNumber))
        assertEquals(listOf(AssetVehicle("c", "789", listOf("/c.jpg"))), page.rows.mapNotNull(AssetBackfillRow::vehicle))
        assertTrue(page.hasMore)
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

        assertEquals(AssetBackfillPage(emptyList(), hasMore = false), reader.backfillPage("previous", 25, shard = 17))
    }

    private fun stubCars(cars: Map<String, Map<String, AttributeValue>>) {
        doAnswer {
            val request = it.getArgument<GetItemRequest>(0)
            assertEquals("cars", request.tableName())
            assertTrue(request.consistentRead())
            assertEquals(
                "carNumber, detailPageNum, detail.images, detail.carCheckSrc, detail.sourceKey, isActive",
                request.projectionExpression(),
            )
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

    private fun car(listingId: String, urls: List<String>, active: Boolean = true, detailSourceKey: String? = null) = mapOf(
        "detailPageNum" to AttributeValue.fromS(listingId),
        "detail" to AttributeValue.fromM(
            buildMap {
                put("images", AttributeValue.fromL(urls.map(AttributeValue::fromS)))
                detailSourceKey?.let { put("sourceKey", AttributeValue.fromS(it)) }
            },
        ),
        "isActive" to AttributeValue.fromBool(active),
    )
}
