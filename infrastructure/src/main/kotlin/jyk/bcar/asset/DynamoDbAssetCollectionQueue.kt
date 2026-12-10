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

class DynamoDbAssetCollectionQueue(
    private val client: DynamoDbClient,
    private val tableName: String,
    private val kind: AssetCollectionKind = AssetCollectionKind.PHOTOS,
    private val clock: Clock = Clock.systemUTC(),
    private val backfillRunId: String? = null,
) : AssetCollectionQueue {
    private val queue = backfillRunId?.let { "asset-vehicle-queue:${kind.name.lowercase()}:$it" } ?: partition(kind)

    suspend fun seed(vehicle: AssetVehicle, sourceVehicle: AssetVehicle? = null): Boolean = withContext(Dispatchers.IO) {
        requireNotNull(backfillRunId)
        require(sourceVehicle == null || sourceVehicle.carNumber == vehicle.carNumber)
        try {
            client.putItem {
                it
                    .tableName(tableName)
                    .item(requestItem(vehicle, kind, queue, sourceVehicle) + sourceItem(sourceVehicle))
                    .conditionExpression("attribute_not_exists(referenceId)")
            }
            true
        } catch (_: ConditionalCheckFailedException) {
            false
        }
    }

    override suspend fun ready(limit: Int): List<AssetCollectionRequest> = withContext(Dispatchers.IO) {
        client
            .queryPaginator {
                it
                    .tableName(tableName)
                    .keyConditionExpression("listingId = :queue")
                    .filterExpression(
                        "(attribute_not_exists(retryAfter) OR retryAfter <= :now) AND " +
                            "(attribute_not_exists(leaseUntil) OR leaseUntil <= :now)",
                    ).expressionAttributeValues(mapOf(":queue" to AttributeValue.fromS(queue), ":now" to number(clock.millis())))
                    .consistentRead(true)
            }.items()
            .asSequence()
            .take(limit)
            .map { item ->
                val carNumber = item.getValue("referenceId").s()
                AssetCollectionRequest(
                    carNumber = carNumber,
                    listingId = item.getValue("sourceListingId").s(),
                    fingerprint = item.getValue(fingerprintAttribute(kind)).s(),
                    generation = item.getValue("generation").s(),
                    queuedSourceKey = item["assetSourceKey"]?.s(),
                    sourceVehicle = item["mirrorSource"]?.s()?.let { sourceKey ->
                        AssetVehicle(
                            carNumber,
                            item.getValue("mirrorListing").s(),
                            item["mirrorImages"]?.l().orEmpty().map(AttributeValue::s),
                            item["mirrorReport"]?.s(),
                            sourceKey,
                        )
                    },
                )
            }.toList()
    }

    override suspend fun claim(request: AssetCollectionRequest): AssetCollectionLease? = withContext(Dispatchers.IO) {
        val now = clock.instant()
        val lease = AssetCollectionLease(request, UUID.randomUUID().toString())
        try {
            client.updateItem {
                it
                    .tableName(tableName)
                    .key(key(request.carNumber, queue))
                    .conditionExpression(
                        "generation = :generation AND (attribute_not_exists(leaseUntil) OR leaseUntil <= :now) AND " +
                            "(attribute_not_exists(retryAfter) OR retryAfter <= :now)",
                    ).updateExpression("SET leaseOwner = :owner, leaseUntil = :until")
                    .expressionAttributeValues(
                        ownerValues(
                            lease,
                        ) + mapOf(
                            ":now" to number(now.toEpochMilli()),
                            ":until" to number(now.plus(if (backfillRunId == null) LEASE else BACKFILL_LEASE).toEpochMilli()),
                        ),
                    )
            }
            lease
        } catch (_: ConditionalCheckFailedException) {
            null
        }
    }

    override suspend fun acknowledge(lease: AssetCollectionLease) = ifOwned {
        client.deleteItem {
            it
                .tableName(tableName)
                .key(key(lease.request.carNumber, queue))
                .conditionExpression(OWNER_CONDITION)
                .expressionAttributeValues(ownerValues(lease))
        }
    }

    override suspend fun defer(lease: AssetCollectionLease) = ifOwned {
        client.updateItem {
            it
                .tableName(tableName)
                .key(key(lease.request.carNumber, queue))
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

    private fun sourceItem(source: AssetVehicle?): Map<String, AttributeValue> = buildMap {
        if (source == null) return@buildMap
        put("mirrorSource", AttributeValue.fromS(source.sourceKey))
        put("mirrorListing", AttributeValue.fromS(source.detailPageNum))
        when (kind) {
            AssetCollectionKind.PHOTOS -> put("mirrorImages", AttributeValue.fromL(source.imageUrls.map(AttributeValue::fromS)))
            AssetCollectionKind.INSPECTION_REPORT -> put("mirrorReport", AttributeValue.fromS(checkNotNull(source.inspectionReportUrl)))
        }
    }

    companion object {
        private const val OWNER_CONDITION = "generation = :generation AND leaseOwner = :owner"

        // The lease exceeds the 15-minute incremental Batch timeout.
        private val LEASE = Duration.ofMinutes(16)
        private val BACKFILL_LEASE = Duration.ofMinutes(95)
        private val RETRY_DELAY = Duration.ofMinutes(30)

        fun enqueue(tableName: String, vehicle: AssetVehicle, kind: AssetCollectionKind): TransactWriteItem = TransactWriteItem
            .builder()
            .put {
                it
                    .tableName(tableName)
                    .item(requestItem(vehicle, kind, partition(kind)))
            }.build()

        private fun partition(kind: AssetCollectionKind) = when (kind) {
            AssetCollectionKind.PHOTOS -> "asset-photo-queue:thebestcar"
            AssetCollectionKind.INSPECTION_REPORT -> "asset-report-queue:thebestcar"
        }

        private fun fingerprintAttribute(kind: AssetCollectionKind) = when (kind) {
            AssetCollectionKind.PHOTOS -> "photoListHash"
            AssetCollectionKind.INSPECTION_REPORT -> "reportUrlHash"
        }

        private fun requestItem(vehicle: AssetVehicle, kind: AssetCollectionKind, queue: String, source: AssetVehicle? = null) =
            key(vehicle.carNumber, queue) + mapOf(
                "sourceListingId" to AttributeValue.fromS(vehicle.listingId),
                "assetSourceKey" to AttributeValue.fromS(source?.sourceKey ?: vehicle.collectionSourceKey),
                fingerprintAttribute(kind) to AttributeValue.fromS(
                    if (source == null) checkNotNull(kind.fingerprint(vehicle)) else vehicle.assetLinkFingerprint(),
                ),
                "generation" to AttributeValue.fromS(UUID.randomUUID().toString()),
            )

        private fun key(carNumber: String, queue: String) = mapOf(
            "listingId" to AttributeValue.fromS(queue),
            "referenceId" to AttributeValue.fromS(carNumber),
        )

        private fun number(value: Long) = AttributeValue.fromN(value.toString())

        private fun ownerValues(lease: AssetCollectionLease) = mapOf(
            ":generation" to AttributeValue.fromS(lease.request.generation),
            ":owner" to AttributeValue.fromS(lease.owner),
        )
    }
}
