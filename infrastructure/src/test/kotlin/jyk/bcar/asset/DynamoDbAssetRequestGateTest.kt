package jyk.bcar.asset

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import org.mockito.ArgumentMatchers.any
import org.mockito.Mockito.CALLS_REAL_METHODS
import org.mockito.Mockito.doAnswer
import org.mockito.Mockito.mock
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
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
        val clock = object : Clock() {
            override fun getZone(): ZoneId = ZoneOffset.UTC

            override fun withZone(zone: ZoneId): Clock = this

            override fun instant(): Instant = Instant.ofEpochMilli(scheduler.currentTime)
        }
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
        val first = DynamoDbAssetRequestGate(client, "references", clock)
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
        assertEquals(429, assertFailsWith<AssetSourceHttpException> { first.acquire() }.status)
        assertEquals(4, grantedAt.size)
    }
}
