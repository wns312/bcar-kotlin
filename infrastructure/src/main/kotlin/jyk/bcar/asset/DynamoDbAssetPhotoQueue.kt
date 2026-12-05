package jyk.bcar.asset

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import java.time.Clock
import java.time.Duration
import java.util.UUID

class DynamoDbAssetPhotoQueue(
    private val client: DynamoDbClient,
    private val tableName: String,
    private val clock: Clock = Clock.systemUTC(),
) : AssetPhotoQueue {
    override suspend fun ready(limit: Int): List<AssetPhotoRequest> = withContext(Dispatchers.IO) {
        client
            .queryPaginator {
                it
                    .tableName(tableName)
                    .keyConditionExpression("listingId = :queue")
                    .filterExpression(
                        "(attribute_not_exists(retryAfter) OR retryAfter <= :now) AND " +
                            "(attribute_not_exists(leaseUntil) OR leaseUntil <= :now)",
                    ).expressionAttributeValues(mapOf(":queue" to AttributeValue.fromS(PARTITION), ":now" to number(clock.millis())))
                    .consistentRead(true)
            }.items()
            .asSequence()
            .take(limit)
            .map {
                AssetPhotoRequest(
                    carNumber = it.getValue("referenceId").s(),
                    listingId = it.getValue("sourceListingId").s(),
                    photoListHash = it.getValue("photoListHash").s(),
                    generation = it.getValue("generation").s(),
                )
            }.toList()
    }

    override suspend fun claim(request: AssetPhotoRequest): AssetPhotoLease? = withContext(Dispatchers.IO) {
        val now = clock.instant()
        val lease = AssetPhotoLease(request, UUID.randomUUID().toString())
        try {
            client.updateItem {
                it
                    .tableName(tableName)
                    .key(key(request.carNumber))
                    .conditionExpression(
                        "generation = :generation AND (attribute_not_exists(leaseUntil) OR leaseUntil <= :now) AND " +
                            "(attribute_not_exists(retryAfter) OR retryAfter <= :now)",
                    ).updateExpression("SET leaseOwner = :owner, leaseUntil = :until")
                    .expressionAttributeValues(
                        ownerValues(
                            lease,
                        ) + mapOf(":now" to number(now.toEpochMilli()), ":until" to number(now.plus(LEASE).toEpochMilli())),
                    )
            }
            lease
        } catch (_: ConditionalCheckFailedException) {
            null
        }
    }

    override suspend fun acknowledge(lease: AssetPhotoLease) = ifOwned {
        client.deleteItem {
            it
                .tableName(tableName)
                .key(key(lease.request.carNumber))
                .conditionExpression(OWNER_CONDITION)
                .expressionAttributeValues(ownerValues(lease))
        }
    }

    override suspend fun defer(lease: AssetPhotoLease) = ifOwned {
        client.updateItem {
            it
                .tableName(tableName)
                .key(key(lease.request.carNumber))
                .conditionExpression(OWNER_CONDITION)
                .updateExpression("SET retryAfter = :retryAfter REMOVE leaseOwner, leaseUntil")
                .expressionAttributeValues(ownerValues(lease) + (":retryAfter" to number(clock.instant().plus(RETRY_DELAY).toEpochMilli())))
        }
    }

    private suspend fun ifOwned(action: () -> Unit) = withContext(Dispatchers.IO) {
        try {
            action()
        } catch (_: ConditionalCheckFailedException) {
            // A newer photo-list observation replaced the previous request, or the lease expired.
        }
    }

    companion object {
        private const val PARTITION = "asset-photo-queue:thebestcar"
        private const val OWNER_CONDITION = "generation = :generation AND leaseOwner = :owner"

        // The lease exceeds the 15-minute incremental Batch timeout.
        private val LEASE = Duration.ofMinutes(16)
        private val RETRY_DELAY = Duration.ofMinutes(30)

        fun enqueue(tableName: String, vehicle: AssetVehicle): TransactWriteItem = TransactWriteItem
            .builder()
            .put {
                it
                    .tableName(tableName)
                    .item(
                        key(vehicle.carNumber) + mapOf(
                            "sourceListingId" to AttributeValue.fromS(vehicle.listingId),
                            "photoListHash" to AttributeValue.fromS(vehicle.photoListHash()),
                            "generation" to AttributeValue.fromS(UUID.randomUUID().toString()),
                        ),
                    )
            }.build()

        private fun key(carNumber: String) = mapOf(
            "listingId" to AttributeValue.fromS(PARTITION),
            "referenceId" to AttributeValue.fromS(carNumber),
        )

        private fun number(value: Long) = AttributeValue.fromN(value.toString())

        private fun ownerValues(lease: AssetPhotoLease) = mapOf(
            ":generation" to AttributeValue.fromS(lease.request.generation),
            ":owner" to AttributeValue.fromS(lease.owner),
        )
    }
}
