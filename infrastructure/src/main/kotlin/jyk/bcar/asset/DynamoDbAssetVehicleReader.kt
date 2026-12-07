package jyk.bcar.asset

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/** Reads only the identifiers and asset URLs already collected by the vehicle pipeline. */
class DynamoDbAssetVehicleReader(
    private val client: DynamoDbClient,
    private val tableName: String,
) {
    suspend fun findByCarNumber(carNumber: String): AssetVehicle? = withContext(Dispatchers.IO) {
        readCar(carNumber)
    }

    suspend fun findActiveByCarNumber(carNumber: String): AssetVehicle? = withContext(Dispatchers.IO) {
        readCar(carNumber, activeOnly = true)
    }

    suspend fun findByListingId(listingId: String): AssetVehicle? = withContext(Dispatchers.IO) {
        val matches = client
            .queryPaginator {
                it
                    .tableName(tableName)
                    .indexName("detailPageNum-index")
                    .keyConditionExpression("detailPageNum = :listing")
                    .expressionAttributeValues(mapOf(":listing" to AttributeValue.fromS(listingId)))
                    .projectionExpression("carNumber")
            }.items()
            .asSequence()
            .mapNotNull { it["carNumber"]?.s() }
            // A listing can be re-registered while the index still points at its previous row.
            .mapNotNull { readCar(it)?.takeIf { car -> car.detailPageNum == listingId } }
            .take(2)
            .toList()
        check(matches.size <= 1) { "Listing ID matched multiple vehicle rows. Select by car number." }
        matches.firstOrNull()
    }

    suspend fun backfillPage(after: String?, limit: Int, includeInactive: Boolean, shard: Int? = null): AssetBackfillPage =
        withContext(Dispatchers.IO) {
            val page = client.scan {
                it
                    .tableName(tableName)
                    .limit(limit)
                    .consistentRead(true)
                    .projectionExpression("carNumber, detailPageNum, detail.images, detail.carCheckSrc, isActive")
                after?.let { key -> it.exclusiveStartKey(mapOf("carNumber" to AttributeValue.fromS(key))) }
                shard?.let { segment -> it.segment(segment).totalSegments(BACKFILL_SHARDS) }
            }
            val rows = page.items().map { item ->
                val carNumber = item.getValue("carNumber").s()
                val eligible = item["isActive"]?.bool() == true || includeInactive && item["isActive"]?.bool() == false
                AssetBackfillRow(carNumber, if (eligible) item.toVehicle(carNumber) else null)
            }
            AssetBackfillPage(rows, page.lastEvaluatedKey().isNotEmpty())
        }

    private fun readCar(carNumber: String, activeOnly: Boolean = false): AssetVehicle? {
        if (carNumber.isBlank() || carNumber.startsWith("_")) return null
        val projection = "carNumber, detailPageNum, detail.images, detail.carCheckSrc"
        val item = client
            .getItem {
                it
                    .tableName(tableName)
                    .key(mapOf("carNumber" to AttributeValue.fromS(carNumber)))
                    .consistentRead(true)
                    .projectionExpression(if (activeOnly) "$projection, isActive" else projection)
            }.item()
        if (activeOnly && item["isActive"]?.bool() != true) return null
        return item.toVehicle(carNumber)
    }

    private fun Map<String, AttributeValue>.toVehicle(carNumber: String): AssetVehicle? {
        if (carNumber.isBlank() || carNumber.startsWith("_")) return null
        val listingId = get("detailPageNum")?.s()?.takeIf(String::isNotBlank) ?: return null
        val detail = get("detail")?.m().orEmpty()
        val imageUrls = detail["images"]
            ?.l()
            .orEmpty()
            .map { it.s().orEmpty() }
        return AssetVehicle(carNumber, listingId, imageUrls, detail["carCheckSrc"]?.s()?.takeIf(String::isNotBlank))
    }

    companion object {
        const val BACKFILL_SHARDS = 1000
    }
}
