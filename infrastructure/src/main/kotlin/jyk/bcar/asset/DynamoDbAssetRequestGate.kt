package jyk.bcar.asset

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.ReturnValuesOnConditionCheckFailure
import java.time.Clock
import kotlin.random.Random

/** Spaces request starts across all workers using the same asset source. */
class DynamoDbAssetRequestGate(
    private val client: DynamoDbClient,
    private val tableName: String,
    private val clock: Clock = Clock.systemUTC(),
    kind: AssetCollectionKind = AssetCollectionKind.PHOTOS,
    detailSource: CarmodooAssetSite? = null,
) {
    private val key = mapOf(
        "listingId" to AttributeValue.fromS(
            if (detailSource != null) {
                "asset-request-gate:${detailSource.sourceKey}"
            } else {
                when (kind) {
                    AssetCollectionKind.PHOTOS -> "asset-request-gate:thebestcar"
                    AssetCollectionKind.INSPECTION_REPORT -> "asset-request-gate:inspection:carmodoo"
                }
            },
        ),
        "referenceId" to AttributeValue.fromS("source"),
    )

    suspend fun acquire() {
        while (true) {
            val retryIn = withContext(Dispatchers.IO) { tryAcquire() } ?: return
            delay(retryIn + Random.nextLong(25, 100))
        }
    }

    suspend fun pauseOn(failure: AssetSourceHttpException) {
        if (failure.status != 403 && failure.status != 429) return
        withContext(NonCancellable + Dispatchers.IO) {
            client.updateItem {
                it
                    .tableName(tableName)
                    .key(key)
                    .updateExpression("SET pausedStatus = if_not_exists(pausedStatus, :status), pausedAt = if_not_exists(pausedAt, :now)")
                    .expressionAttributeValues(
                        mapOf(
                            ":status" to AttributeValue.fromN(failure.status.toString()),
                            ":now" to AttributeValue.fromS(clock.instant().toString()),
                        ),
                    )
            }
        }
    }

    private fun tryAcquire(): Long? {
        val now = clock.millis()
        return try {
            client.updateItem {
                it
                    .tableName(tableName)
                    .key(key)
                    .updateExpression("SET nextRequestAt = :now + if_not_exists(requestIntervalMs, :defaultInterval)")
                    .conditionExpression(
                        "attribute_not_exists(pausedStatus) AND (attribute_not_exists(nextRequestAt) OR nextRequestAt <= :now) " +
                            "AND (attribute_not_exists(requestIntervalMs) OR requestIntervalMs BETWEEN :minInterval AND :maxInterval)",
                    ).expressionAttributeValues(
                        mapOf(
                            ":now" to AttributeValue.fromN(now.toString()),
                            ":defaultInterval" to AttributeValue.fromN("1000"),
                            ":minInterval" to AttributeValue.fromN("250"),
                            ":maxInterval" to AttributeValue.fromN("10000"),
                        ),
                    ).returnValuesOnConditionCheckFailure(ReturnValuesOnConditionCheckFailure.ALL_OLD)
            }
            null
        } catch (ex: ConditionalCheckFailedException) {
            val old = ex.item()
            old["pausedStatus"]?.n()?.toInt()?.let { throw AssetSourceHttpException(it, null) }
            old["requestIntervalMs"]?.let { interval ->
                val value = interval.n()?.toLongOrNull()
                check(value != null && value in 250L..10000L) {
                    "Source request interval must be between 250 and 10000 milliseconds"
                }
            }
            val next = checkNotNull(old["nextRequestAt"]?.n()?.toLong()) { "Source permit state unavailable" }
            (next - clock.millis()).coerceAtLeast(1)
        }
    }
}
