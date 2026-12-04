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
        val identity = "${source.type.name}|${source.order}|${asset.sha256}|${source.sourceUrl}"
        val referenceId = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(identity.encodeToByteArray()))
        val item = mapOf(
            "listingId" to AttributeValue.fromS(source.listingId),
            "referenceId" to AttributeValue.fromS(referenceId),
            "sourceUrl" to AttributeValue.fromS(source.sourceUrl),
            "type" to AttributeValue.fromS(source.type.name),
            "order" to AttributeValue.fromN(source.order.toString()),
            "sha256" to AttributeValue.fromS(asset.sha256),
            "objectKey" to AttributeValue.fromS(asset.objectKey),
            "contentType" to AttributeValue.fromS(asset.contentType),
            "sizeBytes" to AttributeValue.fromN(asset.sizeBytes.toString()),
        )
        try {
            client.putItem {
                it
                    .tableName(tableName)
                    .item(item + ("collectedAt" to AttributeValue.fromS(reference.collectedAt.toString())))
                    .conditionExpression("attribute_not_exists(referenceId)")
                    .returnValuesOnConditionCheckFailure(ReturnValuesOnConditionCheckFailure.ALL_OLD)
            }
            reference
        } catch (ex: ConditionalCheckFailedException) {
            val existing = ex.item()
            check(item.all { (name, value) -> existing[name] == value }) {
                "Existing archive reference metadata conflicts with the requested reference"
            }
            reference.copy(collectedAt = Instant.parse(existing.getValue("collectedAt").s()))
        }
    }
}
