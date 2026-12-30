package jyk.bcar.asset

import jyk.bcar.domain.Car
import jyk.bcar.port.DetailFailureOrigin
import jyk.bcar.port.DetailHttpFailure
import jyk.bcar.source.HttpDetailCarSource
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import org.mockito.ArgumentMatchers.any
import org.mockito.Mockito.CALLS_REAL_METHODS
import org.mockito.Mockito.doAnswer
import org.mockito.Mockito.mock
import org.mockito.Mockito.verify
import org.springframework.http.HttpStatus
import org.springframework.web.reactive.function.client.ClientResponse
import org.springframework.web.reactive.function.client.WebClient
import reactor.core.publisher.Mono
import software.amazon.awssdk.awscore.exception.AwsErrorDetails
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemResponse
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class DynamoDbAssetRequestGateTest {
    @Test
    @OptIn(ExperimentalCoroutinesApi::class)
    fun twoWorkersShareTheSameRateAndStopAfterASourcePause() = runTest {
        val scheduler = testScheduler
        val clock = testClock { scheduler.currentTime }
        val client = mock(DynamoDbClient::class.java, CALLS_REAL_METHODS)
        val grantedAt = mutableListOf<Long>()
        var next = 0L
        var interval: Long? = null
        var pausedStatus: AttributeValue? = null
        doAnswer {
            val request = it.getArgument<UpdateItemRequest>(0)
            assertEquals("references", request.tableName())
            assertEquals("asset-request-gate:thebestcar", request.key().getValue("listingId").s())
            val values = request.expressionAttributeValues()
            if (":status" in values) {
                pausedStatus = values.getValue(":status")
            } else {
                val now = values.getValue(":now").n().toLong()
                assertEquals("SET nextRequestAt = :now + if_not_exists(requestIntervalMs, :defaultInterval)", request.updateExpression())
                if (pausedStatus != null || now < next) {
                    val state = buildMap {
                        put("nextRequestAt", AttributeValue.fromN(next.toString()))
                        pausedStatus?.let { put("pausedStatus", it) }
                    }
                    throw ConditionalCheckFailedException.builder().item(state).build()
                }
                grantedAt.add(now)
                next = now + (interval ?: values.getValue(":defaultInterval").n().toLong())
            }
            UpdateItemResponse.builder().build()
        }.`when`(client).updateItem(any(UpdateItemRequest::class.java))
        doAnswer {
            throw DynamoDbException
                .builder()
                .awsErrorDetails(AwsErrorDetails.builder().errorCode("AccessDeniedException").build())
                .build()
        }.`when`(client).getItem(any(GetItemRequest::class.java))
        val first = DynamoDbAssetRequestGate(client, "references", clock, allowWorkerPacing = true)
        val second = DynamoDbAssetRequestGate(client, "references", clock)

        first.acquire()
        second.acquire()
        assertEquals(2, grantedAt.size)
        assertTrue(grantedAt[1] - grantedAt[0] >= 1000)

        interval = 500
        first.acquire()
        second.acquire()
        assertTrue(grantedAt[3] - grantedAt[2] in 500L until 1000L)

        second.pauseOn(AssetSourceHttpException(429, "60"))
        assertEquals(429, assertFailsWith<AssetSourcePausedException> { first.acquire() }.status)
        assertEquals(4, grantedAt.size)
        verify(client).getItem(any(GetItemRequest::class.java))
    }

    @Test
    fun fallbackReportsFirstResponseThenRefusesBeforeHttpWithoutRewritingThePause() = runTest {
        val client = mock(DynamoDbClient::class.java, CALLS_REAL_METHODS)
        var pauseWrites = 0
        var requests = 0
        doAnswer {
            val request = it.getArgument<UpdateItemRequest>(0)
            if (":status" in request.expressionAttributeValues()) {
                assertTrue(request.updateExpression().contains("pausedAt = if_not_exists"))
                pauseWrites++
            } else if (pauseWrites > 0) {
                val item = mapOf("pausedStatus" to AttributeValue.fromN("403"))
                throw ConditionalCheckFailedException.builder().item(item).build()
            }
            UpdateItemResponse.builder().build()
        }.`when`(client).updateItem(any(UpdateItemRequest::class.java))
        val webClient = WebClient
            .builder()
            .exchangeFunction {
                requests++
                Mono.just(ClientResponse.create(HttpStatus.FORBIDDEN).header("Retry-After", "120").build())
            }.build()
        val source = HttpDetailCarSource(webClient)
        val car = Car("12가1234", "표본", "", "33", "", "", "", 2500)

        suspend fun blocked() = assertFailsWith<DetailHttpFailure> {
            source.collect(car, DynamoDbAssetRequestGate(client, "references"))
        }
        val first = blocked()
        val second = blocked()
        assertEquals(DetailFailureOrigin.HTTP, first.origin)
        assertTrue(first.retryAfterPresent)
        assertEquals(DetailFailureOrigin.GATE, second.origin)
        assertEquals(403, second.status)
        assertEquals(1, requests)
        assertEquals(1, pauseWrites)
    }

    @Test
    @OptIn(ExperimentalCoroutinesApi::class)
    fun photoWorkersPaceIndependentlyAndShareTheSamePause() = runTest {
        val scheduler = testScheduler
        val clock = testClock { scheduler.currentTime }
        val client = mock(DynamoDbClient::class.java, CALLS_REAL_METHODS)
        val checkedAt = mutableListOf<Long>()
        val sharedPermits = mutableListOf<Long>()
        val control = mutableMapOf("workerRequestIntervalMs" to AttributeValue.fromN("1600"))
        doAnswer {
            val request = it.getArgument<GetItemRequest>(0)
            assertEquals("asset-request-gate:thebestcar", request.key().getValue("listingId").s())
            assertTrue(request.consistentRead())
            checkedAt.add(clock.millis())
            GetItemResponse.builder().item(control).build()
        }.`when`(client).getItem(any(GetItemRequest::class.java))
        doAnswer {
            val request = it.getArgument<UpdateItemRequest>(0)
            assertEquals("asset-request-gate:thebestcar", request.key().getValue("listingId").s())
            val values = request.expressionAttributeValues()
            if (":status" in values) {
                control["pausedStatus"] = values.getValue(":status")
            } else {
                sharedPermits += values.getValue(":now").n().toLong()
            }
            UpdateItemResponse.builder().build()
        }.`when`(client).updateItem(any(UpdateItemRequest::class.java))
        val first = DynamoDbAssetRequestGate(client, "references", clock, allowWorkerPacing = true)
        val second = DynamoDbAssetRequestGate(client, "references", clock, allowWorkerPacing = true)

        first.acquire()
        second.acquire()
        first.acquire()
        second.acquire()
        assertEquals(listOf(0L, 0L, 1_600L, 1_600L), checkedAt)

        second.pauseOn(AssetSourceHttpException(429, "60"))
        assertEquals(429, assertFailsWith<AssetSourcePausedException> { first.acquire() }.status)
        assertEquals(3_200L, checkedAt.last())
        assertTrue(sharedPermits.isEmpty())

        control.clear()
        first.acquire()
        assertEquals(listOf(3_200L), sharedPermits)
    }

    @Test
    fun onlyExplicitlyConfiguredImageHostUsesIndependentPacingAndPause() = runTest {
        val db = mock(DynamoDbClient::class.java, CALLS_REAL_METHODS)
        val state = mutableMapOf<String, AttributeValue>()
        val calls = mutableListOf<String>()
        doAnswer {
            val request = it.getArgument<GetItemRequest>(0)
            assertTrue(request.consistentRead())
            assertEquals("asset-request-gate:carmodoo:images", request.key().getValue("listingId").s())
            GetItemResponse.builder().item(state).build()
        }.`when`(db).getItem(any(GetItemRequest::class.java))
        doAnswer {
            val request = it.getArgument<UpdateItemRequest>(0)
            val key = request.key().getValue("listingId").s()
            calls += key
            if (key == "asset-request-gate:thebestcar") {
                throw ConditionalCheckFailedException
                    .builder()
                    .item(mapOf("pausedStatus" to AttributeValue.fromN("403")))
                    .build()
            }
            request.expressionAttributeValues()[":status"]?.let { value -> state["pausedStatus"] = value }
            UpdateItemResponse.builder().build()
        }.`when`(db).updateItem(any(UpdateItemRequest::class.java))
        val original = DynamoDbAssetRequestGate(db, "references")
        val host = "image.carmodoo.com"
        assertEquals(403, assertFailsWith<AssetSourceHttpException> { original.forHost(host).acquire() }.status)
        state["requestIntervalMs"] = AttributeValue.fromN("1000")
        val images = original.forHost(host)
        images.acquire()
        assertEquals(listOf("asset-request-gate:thebestcar", "asset-request-gate:carmodoo:images"), calls)
        for (other in listOf("thebestcar.kr", "photo.carmodoo.com", "image.carmodoo.com.example")) {
            assertEquals(original, original.forHost(other))
        }
        assertEquals(403, assertFailsWith<AssetSourceHttpException> { original.forHost("thebestcar.kr").acquire() }.status)
        images.pauseOn(AssetSourceHttpException(429, null))
        assertEquals(429, assertFailsWith<AssetSourceHttpException> { original.forHost(host).acquire() }.status)
        assertEquals("asset-request-gate:carmodoo:images", calls.last())
        val inspection = DynamoDbAssetRequestGate(db, "references", kind = AssetCollectionKind.INSPECTION_REPORT)
        assertEquals(inspection, inspection.forHost(host))
    }

    private fun testClock(currentMillis: () -> Long): Clock = object : Clock() {
        override fun getZone(): ZoneId = ZoneOffset.UTC

        override fun withZone(zone: ZoneId): Clock = this

        override fun instant(): Instant = Instant.ofEpochMilli(currentMillis())
    }
}
