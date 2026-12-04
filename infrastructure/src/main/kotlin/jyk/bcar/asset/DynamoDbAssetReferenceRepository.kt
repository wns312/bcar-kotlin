package jyk.bcar.asset

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.ReturnValuesOnConditionCheckFailure
import java.security.MessageDigest
import java.time.Instant
import java.util.HexFormat

/** Stores history in a separate table with listingId (partition key) and referenceId (sort key). */
class DynamoDbAssetReferenceRepository(
    private val client: DynamoDbClient,
    private val tableName: String,
) : AssetReferenceRepository {
    override suspend fun saveIfAbsent(reference: AssetReference): AssetReference = withContext(Dispatchers.IO) {
        val source = reference.source
        val asset = reference.asset
        val legacyIdentity = "${source.type.name}|${source.order}|${asset.sha256}|${source.sourceUrl}"
        val identity = source.carNumber?.let { "vehicle|${it.length}:$it|$legacyIdentity" } ?: legacyIdentity
        val referenceId = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(identity.encodeToByteArray()))
        val item = buildMap {
            put("listingId", AttributeValue.fromS(source.listingId))
            put("referenceId", AttributeValue.fromS(referenceId))
            put("sourceUrl", AttributeValue.fromS(source.sourceUrl))
            put("type", AttributeValue.fromS(source.type.name))
            put("order", AttributeValue.fromN(source.order.toString()))
            put("sha256", AttributeValue.fromS(asset.sha256))
            put("objectKey", AttributeValue.fromS(asset.objectKey))
            put("contentType", AttributeValue.fromS(asset.contentType))
            put("sizeBytes", AttributeValue.fromN(asset.sizeBytes.toString()))
            source.carNumber?.let { put("carNumber", AttributeValue.fromS(it)) }
        }
        val collected = buildMap {
            putAll(item)
            put("collectedAt", AttributeValue.fromS(reference.collectedAt.toString()))
            reference.fetchedUrl?.let { put("fetchedUrl", AttributeValue.fromS(it)) }
        }
        try {
            client.putItem {
                it
                    .tableName(tableName)
                    .item(collected)
                    .conditionExpression("attribute_not_exists(referenceId)")
                    .returnValuesOnConditionCheckFailure(ReturnValuesOnConditionCheckFailure.ALL_OLD)
            }
            reference
        } catch (ex: ConditionalCheckFailedException) {
            val existing = ex.item()
            check(item.all { (name, value) -> existing[name] == value }) {
                "Existing archive reference metadata conflicts with the requested reference"
            }
            reference.copy(
                collectedAt = Instant.parse(existing.getValue("collectedAt").s()),
                fetchedUrl = existing["fetchedUrl"]?.s(),
            )
        }
    }
}
