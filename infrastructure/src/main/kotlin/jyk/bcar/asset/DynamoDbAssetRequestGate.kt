package jyk.bcar.asset

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.ReturnValuesOnConditionCheckFailure
import java.time.Clock
import kotlin.random.Random

/** One shared permit per second within an asset source. */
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
        withContext(Dispatchers.IO) {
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
                    .updateExpression("SET nextRequestAt = :next")
                    .conditionExpression(
                        "attribute_not_exists(pausedStatus) AND (attribute_not_exists(nextRequestAt) OR nextRequestAt <= :now)",
                    ).expressionAttributeValues(
                        mapOf(
                            ":now" to AttributeValue.fromN(now.toString()),
                            ":next" to AttributeValue.fromN((now + 1000).toString()),
                        ),
                    ).returnValuesOnConditionCheckFailure(ReturnValuesOnConditionCheckFailure.ALL_OLD)
            }
            null
        } catch (ex: ConditionalCheckFailedException) {
            val old = ex.item()
            old["pausedStatus"]?.n()?.toInt()?.let { throw AssetSourceHttpException(it, null) }
            val next = checkNotNull(old["nextRequestAt"]?.n()?.toLong()) { "Source permit state unavailable" }
            (next - clock.millis()).coerceAtLeast(1)
        }
    }
}
