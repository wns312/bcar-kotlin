package jyk.bcar.asset

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/** Reads only the identifiers and photo URLs already collected by the vehicle pipeline. */
class DynamoDbAssetVehicleReader(
    private val client: DynamoDbClient,
    private val tableName: String,
) {
    suspend fun findByCarNumber(carNumber: String): AssetVehicle? = withContext(Dispatchers.IO) {
        readCar(carNumber)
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

    private fun readCar(carNumber: String): AssetVehicle? {
        if (carNumber.isBlank() || carNumber.startsWith("_")) return null
        val item = client
            .getItem {
                it
                    .tableName(tableName)
                    .key(mapOf("carNumber" to AttributeValue.fromS(carNumber)))
                    .consistentRead(true)
                    .projectionExpression("carNumber, detailPageNum, detail.images")
            }.item()
        val listingId = item["detailPageNum"]?.s()?.takeIf(String::isNotBlank) ?: return null
        val imageUrls = item["detail"]
            ?.m()
            ?.get("images")
            ?.l()
            .orEmpty()
            .map { it.s().orEmpty() }
        return AssetVehicle(carNumber, listingId, imageUrls)
    }
}
