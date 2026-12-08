package jyk.bcar.asset

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.KeysAndAttributes
import software.amazon.awssdk.services.dynamodb.model.ReturnValuesOnConditionCheckFailure
import java.time.Duration
import java.time.Instant

/** Stores history in a separate table with listingId (partition key) and referenceId (sort key). */
class DynamoDbAssetReferenceRepository(
    private val client: DynamoDbClient,
    private val tableName: String,
) : AssetReferenceRepository,
    AssetReferenceLookup,
    CurrentVehiclePhotoWriter,
    CurrentVehiclePhotoLookup {
    override suspend fun saveIfAbsent(reference: AssetReference): AssetReference = withContext(Dispatchers.IO) {
        val source = reference.source
        val asset = reference.asset
        val item = buildMap {
            putAll(key(AssetVersion(source, asset.sha256)))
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

    override suspend fun findExact(versions: List<AssetVersion>): Map<AssetVersion, ArchivedAsset> = withContext(Dispatchers.IO) {
        if (versions.isEmpty()) return@withContext emptyMap()
        require(versions.size <= 100)
        val requested = versions.associateBy(::key)
        var pending = mapOf(
            tableName to KeysAndAttributes
                .builder()
                .keys(requested.keys)
                .consistentRead(true)
                .build(),
        )
        val found = mutableMapOf<AssetVersion, ArchivedAsset>()
        repeat(3) { attempt ->
            val page = client.batchGetItem {
                it
                    .requestItems(pending)
                    .overrideConfiguration { c -> c.apiCallTimeout(Duration.ofSeconds(2)).apiCallAttemptTimeout(Duration.ofSeconds(1)) }
            }
            for (item in page.responses()[tableName].orEmpty()) {
                val version = checkNotNull(requested[item.filterKeys { it in setOf("listingId", "referenceId") }])
                found[version] = readAsset(item, version)
            }
            pending = page.unprocessedKeys()
            if (pending.isEmpty()) return@withContext found
            if (attempt < 2) delay(100L * (attempt + 1))
        }
        error("Archive reference lookup did not process all requested keys")
    }

    override suspend fun saveCurrent(photos: CurrentVehiclePhotos): Unit = withContext(Dispatchers.IO) {
        val observedAt = AttributeValue.fromN(photos.observedAt.toEpochMilli().toString())
        val item = currentKey(photos.listingId, photos.carNumber) + mapOf(
            "carNumber" to AttributeValue.fromS(photos.carNumber),
            "photoListHash" to AttributeValue.fromS(photos.photoListHash),
            "observedAtMs" to observedAt,
            "versionsByOrder" to AttributeValue.fromM(
                photos.versionsByOrder.mapKeys { it.key.toString() }.mapValues { AttributeValue.fromS(it.value) },
            ),
        )
        try {
            client.putItem {
                it
                    .tableName(tableName)
                    .item(item)
                    .conditionExpression("attribute_not_exists(referenceId) OR observedAtMs < :observed")
                    .expressionAttributeValues(mapOf(":observed" to observedAt))
            }
        } catch (_: ConditionalCheckFailedException) {
            // A concurrent collection already recorded an equal or newer observation.
        }
    }

    override suspend fun findCurrent(vehicle: AssetVehicle, sources: List<AssetSource>): List<AssetVersion>? = withContext(Dispatchers.IO) {
        val available = currentVersions(vehicle, sources).associateBy(AssetVersion::source)
        sources.map { source -> available[source] ?: return@withContext null }
    }

    suspend fun findReusablePhotos(vehicle: AssetVehicle, sources: List<AssetSource>): Map<AssetSource, ArchivedAsset> {
        val versions = withContext(Dispatchers.IO) { currentVersions(vehicle, sources) }
        return versions.chunked(100).flatMap { findExact(it).entries }.associate { it.key.source to it.value }
    }

    suspend fun findInspectionHistory(source: AssetSource): List<AssetReference> = withContext(Dispatchers.IO) {
        require(source.type == AssetType.PERFORMANCE_REPORT && source.carNumber != null)
        client
            .queryPaginator {
                it
                    .tableName(tableName)
                    .keyConditionExpression("listingId = :listing")
                    .filterExpression("carNumber = :car AND sourceUrl = :url AND #kind IN (:original, :snapshot)")
                    .expressionAttributeNames(mapOf("#kind" to "type"))
                    .expressionAttributeValues(
                        mapOf(
                            ":listing" to AttributeValue.fromS(source.listingId),
                            ":car" to AttributeValue.fromS(source.carNumber),
                            ":url" to AttributeValue.fromS(source.sourceUrl),
                            ":original" to AttributeValue.fromS(AssetType.PERFORMANCE_REPORT.name),
                            ":snapshot" to AttributeValue.fromS(AssetType.PERFORMANCE_REPORT_SNAPSHOT.name),
                        ),
                    ).consistentRead(true)
            }.items()
            .map { item ->
                val kind = AssetType.valueOf(item.getValue("type").s())
                val matchedSource = source.copy(type = kind)
                val asset = readAsset(item, AssetVersion(matchedSource, item.getValue("sha256").s()))
                AssetReference(matchedSource, asset, Instant.parse(item.getValue("collectedAt").s()), item["fetchedUrl"]?.s())
            }
    }

    private fun currentVersions(vehicle: AssetVehicle, sources: List<AssetSource>): List<AssetVersion> {
        require(sources.all { vehicle.imageSource(it.order) == it })
        if (sources.isEmpty()) return emptyList()
        val current = client
            .getItem {
                it
                    .tableName(tableName)
                    .key(currentKey(vehicle.listingId, vehicle.carNumber))
                    .consistentRead(true)
                    .overrideConfiguration { c -> c.apiCallTimeout(Duration.ofSeconds(2)).apiCallAttemptTimeout(Duration.ofSeconds(1)) }
            }.item()
        if (current.isEmpty()) return findUniqueHistory(vehicle, sources)
        if (current["carNumber"]?.s() != vehicle.carNumber ||
            current["photoListHash"]?.s() != vehicle.photoListHash()
        ) {
            return emptyList()
        }
        val hashes = current.getValue("versionsByOrder").m()
        return sources.mapNotNull { source ->
            hashes[source.order.toString()]?.s()?.let { AssetVersion(source, it) }
        }
    }

    private fun findUniqueHistory(vehicle: AssetVehicle, sources: List<AssetSource>): List<AssetVersion> {
        val byOrder = sources.associateBy(AssetSource::order)
        val hashes = mutableMapOf<Int, String>()
        val ambiguous = mutableSetOf<Int>()
        val items = client
            .queryPaginator {
                it
                    .tableName(tableName)
                    .keyConditionExpression("listingId = :listing")
                    .filterExpression("carNumber = :car AND #kind = :kind")
                    .projectionExpression("#position, sourceUrl, sha256")
                    .expressionAttributeNames(mapOf("#kind" to "type", "#position" to "order"))
                    .expressionAttributeValues(
                        mapOf(
                            ":listing" to AttributeValue.fromS(vehicle.listingId),
                            ":car" to AttributeValue.fromS(vehicle.carNumber),
                            ":kind" to AttributeValue.fromS(AssetType.VEHICLE_IMAGE.name),
                        ),
                    ).consistentRead(true)
                    .overrideConfiguration { c -> c.apiCallTimeout(Duration.ofSeconds(2)).apiCallAttemptTimeout(Duration.ofSeconds(1)) }
            }.items()
        for (item in items) {
            val order = item["order"]?.n()?.toIntOrNull() ?: continue
            val source = byOrder[order] ?: continue
            if (item["sourceUrl"]?.s() != source.sourceUrl) continue
            val hash = item.getValue("sha256").s()
            val previous = hashes.putIfAbsent(order, hash)
            if (previous != null && previous != hash) ambiguous += order
        }
        return sources.mapNotNull { source ->
            hashes[source.order]?.takeUnless { source.order in ambiguous }?.let { AssetVersion(source, it) }
        }
    }

    private fun currentKey(listingId: String, carNumber: String): Map<String, AttributeValue> = mapOf(
        "listingId" to AttributeValue.fromS("asset-current:$listingId"),
        "referenceId" to AttributeValue.fromS(sha256Hex(carNumber.encodeToByteArray())),
    )

    private fun key(version: AssetVersion): Map<String, AttributeValue> {
        val source = version.source
        val legacyIdentity = "${source.type.name}|${source.order}|${version.sha256}|${source.sourceUrl}"
        val identity = source.carNumber?.let { "vehicle|${it.length}:$it|$legacyIdentity" } ?: legacyIdentity
        return mapOf(
            "listingId" to AttributeValue.fromS(source.listingId),
            "referenceId" to AttributeValue.fromS(sha256Hex(identity.encodeToByteArray())),
        )
    }

    private fun readAsset(item: Map<String, AttributeValue>, version: AssetVersion): ArchivedAsset {
        val source = version.source
        check(
            item["sourceUrl"]?.s() == source.sourceUrl &&
                item["carNumber"]?.s() == source.carNumber &&
                item["type"]?.s() == source.type.name &&
                item["order"]?.n()?.toIntOrNull() == source.order &&
                item["sha256"]?.s() == version.sha256,
        ) { "Archive reference differs from the requested version" }
        return ArchivedAsset(
            sha256 = version.sha256,
            objectKey = item.getValue("objectKey").s(),
            contentType = item.getValue("contentType").s(),
            sizeBytes = item.getValue("sizeBytes").n().toLong(),
        )
    }
}
