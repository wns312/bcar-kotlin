package jyk.bcar.asset

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.ReturnValue
import java.time.Clock
import java.time.Duration
import java.util.UUID

/** A single checkpoint per run. The lease exceeds the 30-minute Batch job timeout. */
class DynamoDbAssetBackfillCheckpoint(
    private val client: DynamoDbClient,
    private val tableName: String,
    runId: String,
    private val clock: Clock = Clock.systemUTC(),
    private val leaseDuration: Duration = Duration.ofMinutes(35),
) {
    private val key = mapOf(
        "listingId" to AttributeValue.fromS("asset-backfill:$runId"),
        "referenceId" to AttributeValue.fromS("progress"),
    )

    suspend fun isComplete(scope: String): Boolean = withContext(Dispatchers.IO) {
        val item = client.getItem { it.tableName(tableName).key(key).consistentRead(true) }.item()
        item["runScope"]?.s() == scope && item["scanComplete"]?.bool() == true
    }

    suspend fun <T> use(
        scope: String,
        action: suspend (after: String?, complete: Boolean, advance: suspend (String?, Boolean) -> Unit) -> T,
    ): T {
        val owner = AttributeValue.fromS(UUID.randomUUID().toString())
        val now = clock.instant()
        val state = withContext(Dispatchers.IO) {
            try {
                client
                    .updateItem {
                        it
                            .tableName(tableName)
                            .key(key)
                            .updateExpression("SET runScope = if_not_exists(runScope, :scope), leaseOwner = :owner, leaseUntil = :expiry")
                            .conditionExpression(
                                "(attribute_not_exists(runScope) OR runScope = :scope) AND " +
                                    "(attribute_not_exists(leaseUntil) OR leaseUntil <= :now)",
                            ).expressionAttributeValues(
                                mapOf(
                                    ":scope" to AttributeValue.fromS(scope),
                                    ":owner" to owner,
                                    ":now" to AttributeValue.fromN(now.epochSecond.toString()),
                                    ":expiry" to AttributeValue.fromN(now.plus(leaseDuration).epochSecond.toString()),
                                ),
                            ).returnValues(ReturnValue.ALL_NEW)
                    }.attributes()
            } catch (_: ConditionalCheckFailedException) {
                error("Backfill run already has a worker or was started with different source settings")
            }
        }
        return try {
            action(state["scanAfter"]?.s(), state["scanComplete"]?.bool() == true) { cursor, complete ->
                advance(owner, cursor, complete)
            }
        } finally {
            withContext(NonCancellable + Dispatchers.IO) {
                try {
                    client.updateItem {
                        it
                            .tableName(tableName)
                            .key(key)
                            .updateExpression("REMOVE leaseOwner, leaseUntil")
                            .conditionExpression("leaseOwner = :owner")
                            .expressionAttributeValues(mapOf(":owner" to owner))
                    }
                } catch (_: ConditionalCheckFailedException) {
                    // A newer worker owns the lease.
                }
            }
        }
    }

    private suspend fun advance(owner: AttributeValue, cursor: String?, complete: Boolean) = withContext(Dispatchers.IO) {
        client.updateItem {
            it
                .tableName(tableName)
                .key(key)
                .conditionExpression("leaseOwner = :owner AND leaseUntil > :now")
                .expressionAttributeValues(
                    buildMap {
                        put(":owner", owner)
                        put(":now", AttributeValue.fromN(clock.instant().epochSecond.toString()))
                        cursor?.let { put(":cursor", AttributeValue.fromS(it)) }
                        if (complete) put(":complete", AttributeValue.fromBool(true))
                    },
                ).updateExpression(if (complete) "SET scanComplete = :complete REMOVE scanAfter" else "SET scanAfter = :cursor")
        }
        Unit
    }
}
