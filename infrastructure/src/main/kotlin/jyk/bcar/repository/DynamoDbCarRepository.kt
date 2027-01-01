package jyk.bcar.repository

import com.fasterxml.jackson.annotation.JsonIgnoreProperties
import com.fasterxml.jackson.databind.DeserializationFeature
import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import jyk.bcar.asset.AssetCollectionKind
import jyk.bcar.asset.AssetCollectionOutcome
import jyk.bcar.asset.AssetCollectionStage
import jyk.bcar.asset.AssetVehicle
import jyk.bcar.asset.DynamoDbAssetCollectionQueue
import jyk.bcar.asset.InspectionReportArchive
import jyk.bcar.asset.logAssetCollection
import jyk.bcar.configuration.DynamoDbProperties
import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail
import jyk.bcar.domain.CategoryTree
import jyk.bcar.domain.OptionEvidence
import jyk.bcar.domain.UploadStatus
import jyk.bcar.domain.withDealerMatch
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.slf4j.LoggerFactory
import org.springframework.stereotype.Component
import software.amazon.awssdk.core.client.config.ClientOverrideConfiguration
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.ReturnValue
import software.amazon.awssdk.services.dynamodb.model.ScanRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.WriteRequest
import java.time.Duration
import java.time.Instant

@Component
class DynamoDbCarRepository(
    private val properties: DynamoDbProperties,
    private val client: DynamoDbClient = defaultClient(),
) : CarRepository,
    DraftCarRepository,
    PipelineControlRepository,
    CategoryTreeRepository {
    companion object {
        private const val BATCH_WRITE_LIMIT = 25
        private const val ASSIGNED_USER_INDEX = "assignedUserId-index"
        private const val CONTROL_KEY = "_control"
        private const val STOP_DETAIL_ATTR = "stopDetail"
        private const val CHAINS_DONE_ATTR = "detailChainsDone"
        private const val CATEGORIES_KEY = "_categories"
        private const val TREE_ATTR = "tree"

        // Fargate에서 async(netty) 클라이언트가 응답 없이 매달린 적 있음. Secrets Manager와 같은 sync(apache) 경로 + 타임아웃
        fun defaultClient(): DynamoDbClient =
            DynamoDbClient
                .builder()
                .region(Region.AP_NORTHEAST_2)
                .overrideConfiguration(
                    ClientOverrideConfiguration
                        .builder()
                        .apiCallTimeout(Duration.ofMinutes(2))
                        .apiCallAttemptTimeout(Duration.ofSeconds(30))
                        .build(),
                ).build()
    }

    private val logger = LoggerFactory.getLogger(this::class.java)

    // 저장해 둔 트리에 모르는 필드가 생겨도 읽기는 계속돼야 한다
    @JsonIgnoreProperties("modelCount", "detailModelCount")
    private abstract class CategoryTreeMixin

    private val objectMapper = jacksonObjectMapper()
        .addMixIn(CategoryTree::class.java, CategoryTreeMixin::class.java)
        .configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false)

    override suspend fun reconcileDrafts(collected: Map<String, Car>): Int = withContext(Dispatchers.IO) {
        DynamoDbDraftReconciler(
            client,
            properties.carsTable,
            repairEncoding = System.getenv("BCAR_REPAIR_DRAFT_ENCODING") == "true",
        ).reconcile(collected)
    }

    override suspend fun findAll(segment: Int, totalSegments: Int): List<Car> = scanCars(segment, totalSegments, activeOnly = false)

    override suspend fun findActive(segment: Int, totalSegments: Int): List<Car> = scanCars(segment, totalSegments, activeOnly = true)

    private suspend fun scanCars(segment: Int, totalSegments: Int, activeOnly: Boolean): List<Car> = withContext(Dispatchers.IO) {
        require(segment in 0 until totalSegments) { "segment=$segment out of range for totalSegments=$totalSegments" }
        val builder = ScanRequest.builder().tableName(properties.carsTable)
        if (totalSegments > 1) builder.segment(segment).totalSegments(totalSegments)
        if (activeOnly) {
            builder.filterExpression("isActive = :active").expressionAttributeValues(mapOf(":active" to AttributeValue.fromBool(true)))
        }
        // Convert each page before fetching the next. A filtered page can be empty and still have a cursor.
        val cars = mutableListOf<Car>()
        var pages = 0
        do {
            val page = client.scanChecked(builder.build()) { retry ->
                logger.warn("Car scan checksum mismatch: segment=$segment page=${pages + 1} retry=$retry")
            }
            pages++
            for (item in page.items()) {
                if (!item.getValue("carNumber").s().startsWith("_")) cars += itemToCar(item)
            }
            builder.exclusiveStartKey(page.lastEvaluatedKey())
        } while (page.lastEvaluatedKey().isNotEmpty())
        logger.info("Scanned ${cars.size} cars (segment $segment/$totalSegments pages=$pages activeOnly=$activeOnly)")
        cars
    }

    override suspend fun refreshDisclosures(car: Car, observed: CarDetail): Boolean = withContext(Dispatchers.IO) {
        val old = requireNotNull(car.detail)
        val checked = requireNotNull(observed.disclosureCheckedAt)
        val values = mutableMapOf(
            ":active" to AttributeValue.fromBool(true),
            ":listing" to s(car.detailPageNum),
            ":old" to AttributeValue.fromM(detailToItem(old)),
            ":agency" to s(car.agency),
            ":checked" to s(checked.toString()),
            ":options" to AttributeValue.fromL(observed.options.map(::s)),
        )
        val set = mutableListOf("#d.disclosureCheckedAt = :checked", "#d.#options = :options")
        val remove = mutableListOf<String>()
        if (observed.optionEvidence != null) {
            set += "#d.optionEvidence = :evidence"
            values[":evidence"] = evidenceItem(requireNotNull(observed.optionEvidence))
        } else if (old.optionEvidence != null) {
            remove += "#d.optionEvidence"
        }
        // A different mirror may have supplied the photos. Keep their source and the original trade fields.
        val dealer = observed.ownDealer
        if (dealer != null && old.withDealerMatch(car, dealer).ownDealer != null) {
            set += "#d.ownDealer = :dealer"
            values[":dealer"] = s(dealer)
        } else if (old.ownDealer != null) {
            remove += "#d.ownDealer"
        }
        for ((field, flag) in listOf("hasSeizure" to observed.hasSeizure, "hasMortgage" to observed.hasMortgage)) {
            if (flag == null) {
                remove.add("#d.$field")
            } else {
                set.add("#d.$field = :$field")
                values[":$field"] = AttributeValue.fromBool(flag)
            }
        }
        val update = "SET " + set.joinToString() + if (remove.isEmpty()) "" else " REMOVE " + remove.joinToString()
        try {
            client.updateItem {
                it
                    .tableName(properties.carsTable)
                    .key(mapOf("carNumber" to s(car.carNumber)))
                    .updateExpression(update)
                    .conditionExpression("isActive = :active AND detailPageNum = :listing AND agency = :agency AND #d = :old")
                    .expressionAttributeNames(mapOf("#d" to "detail", "#options" to "options"))
                    .expressionAttributeValues(values)
            }
            true
        } catch (_: ConditionalCheckFailedException) {
            false
        }
    }

    override suspend fun findByAssignedUser(userId: String): List<Car> = withContext(Dispatchers.IO) {
        client
            .queryPaginator {
                it
                    .tableName(properties.carsTable)
                    .indexName(ASSIGNED_USER_INDEX)
                    .keyConditionExpression("assignedUserId = :u")
                    .expressionAttributeValues(mapOf(":u" to s(userId)))
            }.items()
            .map(::itemToCar)
    }

    override suspend fun saveAll(cars: List<Car>) = withContext(Dispatchers.IO) {
        logger.info("Saving ${cars.size} cars to ${properties.carsTable}")
        cars.chunked(BATCH_WRITE_LIMIT).forEach { chunk ->
            val writes = chunk.map { car ->
                WriteRequest.builder().putRequest { it.item(carToItem(car)) }.build()
            }
            var unprocessed = mapOf(properties.carsTable to writes)
            while (unprocessed.isNotEmpty()) {
                unprocessed = client.batchWriteItem { it.requestItems(unprocessed) }.unprocessedItems()
                if (unprocessed.isNotEmpty()) delay(200)
            }
        }
    }

    override suspend fun saveCollectedDetails(cars: List<Car>) {
        val queueTable = properties.assetPhotoQueueTable ?: return saveAll(cars)
        val requests = cars.map { car ->
            val detail = car.detail
            val queued = if (car.isActive && car.detailPageNum.isNotBlank() && detail != null) {
                val vehicle = AssetVehicle(
                    car.carNumber,
                    car.detailPageNum,
                    detail.images,
                    detail.carCheckSrc,
                    detailSourceKey = detail.sourceKey,
                )
                val kinds = buildList {
                    if (detail.images.any(String::isNotBlank)) {
                        add(AssetCollectionKind.PHOTOS)
                    }
                    if (properties.assetReportQueueEnabled && vehicle.inspectionSource()?.let(InspectionReportArchive::accepts) == true) {
                        add(AssetCollectionKind.INSPECTION_REPORT)
                    }
                }
                CollectedAssetRequests(vehicle, kinds).takeIf { kinds.isNotEmpty() }
            } else {
                null
            }
            car to queued
        }
        val (queued, other) = requests.partition { it.second != null }
        saveAll(other.map { it.first })
        withContext(Dispatchers.IO) {
            for ((car, request) in queued) {
                val assets = checkNotNull(request)
                val assetRequests = assets.kinds.map { DynamoDbAssetCollectionQueue.enqueue(queueTable, assets.vehicle, it) }
                val detail = checkNotNull(car.detail)
                val saveDetail = TransactWriteItem
                    .builder()
                    .update {
                        it
                            .tableName(properties.carsTable)
                            .key(mapOf("carNumber" to s(car.carNumber)))
                            .updateExpression("SET #detail = :detail REMOVE detailError")
                            .conditionExpression(
                                "isActive = :active AND detailPageNum = :listing AND agency = :agency AND attribute_not_exists(#detail)",
                            ).expressionAttributeNames(mapOf("#detail" to "detail"))
                            .expressionAttributeValues(
                                mapOf(
                                    ":active" to AttributeValue.fromBool(true),
                                    ":listing" to s(car.detailPageNum),
                                    ":agency" to s(car.agency),
                                    ":detail" to AttributeValue.fromM(detailToItem(detail)),
                                ),
                            )
                    }.build()
                try {
                    client.transactWriteItems { it.transactItems(listOf(saveDetail) + assetRequests) }
                    for (kind in assets.kinds) {
                        logAssetCollection(
                            assets.vehicle.collectionSourceKey,
                            kind,
                            AssetCollectionStage.DETAIL,
                            AssetCollectionOutcome.QUEUED,
                        )
                    }
                } catch (ex: TransactionCanceledException) {
                    if (ex.cancellationReasons().firstOrNull()?.code() != "ConditionalCheckFailed") throw ex
                    logger.info("Vehicle {} changed while collecting details. No assets queued for the old listing.", car.carNumber)
                }
            }
        }
    }

    private data class CollectedAssetRequests(
        val vehicle: AssetVehicle,
        val kinds: List<AssetCollectionKind>,
    )

    override suspend fun isDetailCollectionStopped(): Boolean = withContext(Dispatchers.IO) {
        client
            .getItem {
                it.tableName(properties.carsTable).key(mapOf("carNumber" to AttributeValue.fromS(CONTROL_KEY)))
            }.item()[STOP_DETAIL_ATTR]
            ?.bool() == true
    }

    override suspend fun markDetailChainDone(): Int = withContext(Dispatchers.IO) {
        client
            .updateItem {
                it
                    .tableName(properties.carsTable)
                    .key(mapOf("carNumber" to AttributeValue.fromS(CONTROL_KEY)))
                    .updateExpression("ADD $CHAINS_DONE_ATTR :one")
                    .expressionAttributeValues(mapOf(":one" to n(1)))
                    .returnValues(ReturnValue.UPDATED_NEW)
            }.attributes()
            .getValue(CHAINS_DONE_ATTR)
            .n()
            .toInt()
    }

    // ponytail: 트리(130KB)를 아이템 하나에 통째로. 400KB 한도에 닿으면 gzip하거나 별도 테이블로
    override suspend fun findCategoryTree(): CategoryTree? = withContext(Dispatchers.IO) {
        client
            .getItem {
                it.tableName(properties.carsTable).key(mapOf("carNumber" to AttributeValue.fromS(CATEGORIES_KEY)))
            }.item()[TREE_ATTR]
            ?.s()
            ?.let { objectMapper.readValue(it, CategoryTree::class.java) }
    }

    override suspend fun saveCategoryTree(tree: CategoryTree) = withContext(Dispatchers.IO) {
        client.putItem {
            it.tableName(properties.carsTable).item(
                mapOf(
                    "carNumber" to s(CATEGORIES_KEY),
                    TREE_ATTR to s(objectMapper.writeValueAsString(tree)),
                    "updatedAt" to s(Instant.now().toString()),
                ),
            )
        }
        Unit
    }

    override suspend fun resetDetailChains() = withContext(Dispatchers.IO) {
        client.updateItem {
            it
                .tableName(properties.carsTable)
                .key(mapOf("carNumber" to AttributeValue.fromS(CONTROL_KEY)))
                .updateExpression("SET $CHAINS_DONE_ATTR = :zero")
                .expressionAttributeValues(mapOf(":zero" to n(0)))
        }
        Unit
    }
}

internal fun carToItem(car: Car): Map<String, AttributeValue> = buildMap {
    put("carNumber", s(car.carNumber))
    put("title", s(car.title))
    put("company", s(car.company))
    put("detailPageNum", s(car.detailPageNum))
    put("agency", s(car.agency))
    put("seller", s(car.seller))
    put("sellerPhone", s(car.sellerPhone))
    put("price", n(car.price))
    put("isActive", AttributeValue.fromBool(car.isActive))
    car.detail?.let { put("detail", AttributeValue.fromM(detailToItem(it))) }
    car.detailError?.let { put("detailError", s(it)) }
    car.assignedUserId?.let { put("assignedUserId", s(it)) }
    car.assignedAt?.let { put("assignedAt", s(it.toString())) }
    car.targetSite?.let { put("targetSite", s(it)) }
    put("uploadStatus", s(car.uploadStatus.name))
    car.uploadedAt?.let { put("uploadedAt", s(it.toString())) }
    car.uploadError?.let { put("uploadError", s(it)) }
    if (car.uploadAttempts > 0) put("uploadAttempts", n(car.uploadAttempts))
    car.externalId?.let { put("externalId", s(it)) }
    if (car.paid) put("paid", AttributeValue.fromBool(true))
}

internal fun itemToCar(item: Map<String, AttributeValue>): Car =
    Car(
        carNumber = item.str("carNumber"),
        title = item.str("title"),
        company = item.str("company"),
        detailPageNum = item.str("detailPageNum"),
        agency = item.str("agency"),
        seller = item.str("seller"),
        sellerPhone = item.str("sellerPhone"),
        price = item.int("price"),
        isActive = item.getValue("isActive").bool(),
        detail = item["detail"]?.m()?.let(::itemToDetail),
        detailError = item["detailError"]?.s(),
        assignedUserId = item["assignedUserId"]?.s(),
        assignedAt = item["assignedAt"]?.s()?.let(Instant::parse),
        targetSite = item["targetSite"]?.s(),
        uploadStatus = item["uploadStatus"]?.s()?.let(UploadStatus::valueOf) ?: UploadStatus.NONE,
        uploadedAt = item["uploadedAt"]?.s()?.let(Instant::parse),
        uploadError = item["uploadError"]?.s(),
        uploadAttempts = item["uploadAttempts"]?.n()?.toInt() ?: 0,
        externalId = item["externalId"]?.s(),
        paid = item["paid"]?.bool() ?: false,
    )

private fun evidenceItem(evidence: OptionEvidence): AttributeValue = AttributeValue.fromM(
    mapOf("source" to s(evidence.source), "checked" to n(evidence.checked), "unchecked" to n(evidence.unchecked)),
)

private fun detailToItem(detail: CarDetail): Map<String, AttributeValue> = buildMap {
    put("category", s(detail.category))
    put("displacement", n(detail.displacement))
    put("modelYear", s(detail.modelYear))
    put("mileage", n(detail.mileage))
    put("color", s(detail.color))
    put("gearBox", s(detail.gearBox))
    put("fuelType", s(detail.fuelType))
    put("presentationNumber", s(detail.presentationNumber))
    put("hasAccident", s(detail.hasAccident))
    put("registerNumber", s(detail.registerNumber))
    put("presentationsDate", s(detail.presentationsDate))
    detail.hasSeizure?.let { put("hasSeizure", AttributeValue.fromBool(it)) }
    detail.hasMortgage?.let { put("hasMortgage", AttributeValue.fromBool(it)) }
    if (detail.options.isNotEmpty() || detail.disclosureCheckedAt != null) put("options", AttributeValue.fromL(detail.options.map(::s)))
    detail.optionEvidence?.let { put("optionEvidence", evidenceItem(it)) }
    detail.disclosureCheckedAt?.let { put("disclosureCheckedAt", s(it.toString())) }
    put("carCheckSrc", s(detail.carCheckSrc))
    put("images", AttributeValue.fromL(detail.images.map(::s)))
    detail.sourceKey?.let { put("sourceKey", s(it)) }
    detail.tradeType?.let { put("tradeType", s(it)) }
    detail.sellingDealer?.let { put("sellingDealer", s(it)) }
    detail.ownDealer?.let { put("ownDealer", s(it)) }
}

private fun itemToDetail(item: Map<String, AttributeValue>): CarDetail =
    CarDetail(
        category = item.str("category"),
        displacement = item.int("displacement"),
        modelYear = item.str("modelYear"),
        mileage = item.int("mileage"),
        color = item.str("color"),
        gearBox = item.str("gearBox"),
        fuelType = item.str("fuelType"),
        presentationNumber = item.str("presentationNumber"),
        hasAccident = item.str("hasAccident"),
        registerNumber = item.str("registerNumber"),
        presentationsDate = item.str("presentationsDate"),
        hasSeizure = item["hasSeizure"]?.bool(),
        hasMortgage = item["hasMortgage"]?.bool(),
        options = item["options"]?.l()?.map { it.s() }.orEmpty(),
        optionEvidence = item["optionEvidence"]?.m()?.let { OptionEvidence(it.str("source"), it.int("checked"), it.int("unchecked")) },
        disclosureCheckedAt = item["disclosureCheckedAt"]?.s()?.let(Instant::parse),
        carCheckSrc = item.str("carCheckSrc"),
        images = item.getValue("images").l().map { it.s() },
        sourceKey = item["sourceKey"]?.s(),
        tradeType = item["tradeType"]?.s(),
        sellingDealer = item["sellingDealer"]?.s(),
        ownDealer = item["ownDealer"]?.s(),
    )

private fun s(value: String): AttributeValue = AttributeValue.fromS(value)

private fun n(value: Int): AttributeValue = AttributeValue.fromN(value.toString())

private fun Map<String, AttributeValue>.str(key: String): String = getValue(key).s()

private fun Map<String, AttributeValue>.int(key: String): Int = getValue(key).n().toInt()
