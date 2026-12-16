package jyk.bcar.repository

import jyk.bcar.domain.Car
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import org.slf4j.LoggerFactory
import software.amazon.awssdk.core.exception.Crc32MismatchException
import software.amazon.awssdk.core.exception.SdkClientException
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.ScanRequest
import software.amazon.awssdk.services.dynamodb.model.ScanResponse
import kotlin.random.Random
import kotlin.time.TimeSource

private typealias DraftItem = Map<String, AttributeValue>

private val draftFields = listOf("title", "company", "detailPageNum", "agency", "seller", "sellerPhone", "price", "isActive")
private val assignmentFields = listOf("uploadStatus", "assignedUserId", "assignedAt", "targetSite")
private val projection = listOf("carNumber") + draftFields + assignmentFields
private val projectionNames = projection.associateBy { "#$it" }
private val projectionExpression = projectionNames.keys.joinToString(", ")

/** 한 번의 수집에만 사용한다. 전체 Scan이 끝나기 전에는 차량을 저장하지 않는다. */
internal class DynamoDbDraftReconciler(
    private val client: DynamoDbClient,
    private val table: String,
) {
    private val logger = LoggerFactory.getLogger(this::class.java)
    private var retries = 0
    private var conflicts = 0

    suspend fun reconcile(collected: Map<String, Car>): Int {
        require(collected.isNotEmpty() && collected.keys.none { it.startsWith("_") }) { "Invalid draft snapshot" }
        val started = TimeSource.Monotonic.markNow()
        val remaining = collected.keys.toMutableSet()
        val changes = mutableListOf<Change>()
        var pages = 0
        var scanned = 0
        var request = ScanRequest
            .builder()
            .tableName(table)
            .projectionExpression(projectionExpression)
            .expressionAttributeNames(projectionNames)
            .build()
        while (true) {
            val page = scanPage(request, pages + 1)
            pages++
            for (item in page.items()) {
                val number = item.getValue("carNumber").s()
                if (number.startsWith("_")) continue
                scanned++
                remaining.remove(number)
                val fresh = collected[number]
                val next = Car.reconcileDraft(itemToCar(item), fresh) ?: continue
                changes += Change(item, next)
            }
            if (page.lastEvaluatedKey().isEmpty()) break
            request = request.toBuilder().exclusiveStartKey(page.lastEvaluatedKey()).build()
        }
        val inactive = changes.count { !it.next.isActive }
        logger.info(
            "Draft scan completed: pages=$pages, retries=$retries, scanned=$scanned, unique=${collected.size}, " +
                "new=${remaining.size}, updated=${changes.size - inactive}, deactivated=$inactive, elapsed=${started.elapsedNow()}",
        )
        val writing = TimeSource.Monotonic.markNow()
        for (number in remaining) {
            val fresh = collected.getValue(number)
            save(Change(null, fresh.copy(isActive = true, detail = null)))
        }
        for (change in changes) save(change)
        logger.info("Draft writes completed: conflicts=$conflicts, elapsed=${writing.elapsedNow()}")
        return remaining.size + changes.size
    }

    private suspend fun scanPage(request: ScanRequest, page: Int): ScanResponse {
        var attempt = 1
        while (true) {
            currentCoroutineContext().ensureActive()
            try {
                return client.scan(request)
            } catch (ex: SdkClientException) {
                if (attempt >= 3 || generateSequence<Throwable>(ex) { it.cause }.none { it is Crc32MismatchException }) throw ex
                retries++
                logger.warn("Draft scan checksum mismatch: page=$page, retry=$attempt")
                delay(Random.nextLong(100L * attempt, 200L * attempt + 1))
                attempt++
            }
        }
    }

    private suspend fun save(change: Change) {
        currentCoroutineContext().ensureActive()
        val (before, next) = change
        try {
            if (before == null) {
                client.putItem {
                    it.tableName(table).item(carToItem(next)).conditionExpression("attribute_not_exists(carNumber)")
                }
            } else {
                update(before, next)
            }
        } catch (ex: ConditionalCheckFailedException) {
            currentCoroutineContext().ensureActive()
            conflicts++
            val current = client
                .getItem {
                    it
                        .tableName(table)
                        .key(change.key)
                        .consistentRead(true)
                        .projectionExpression(projectionExpression)
                        .expressionAttributeNames(projectionNames)
                }.item()
            if (current.isEmpty()) throw ex
            // 응답 유실 후 SDK가 같은 쓰기를 다시 보냈을 수 있다.
            val revised = Car.reconcileDraft(itemToCar(current), next.takeIf { it.isActive }) ?: return
            // 사라진 차량의 할당만 바뀌었을 때에 한해 최신 업로드 상태로 한 번 더 시도한다.
            if (before == null || next.isActive || draftFields.any { current[it] != before[it] }) throw ex
            currentCoroutineContext().ensureActive()
            update(current, revised)
        }
    }

    private data class Change(
        val before: DraftItem?,
        val next: Car,
    ) {
        val key get() = mapOf("carNumber" to AttributeValue.fromS(next.carNumber))
    }

    private fun update(before: DraftItem, next: Car) {
        val fields = if (next.isActive) draftFields else draftFields + assignmentFields
        val values = mutableMapOf<String, AttributeValue>()
        val condition = fields.joinToString(" AND ") { field ->
            val old = before[field]
            if (old == null) {
                "attribute_not_exists(#$field)"
            } else {
                values[":old_$field"] = old
                "#$field = :old_$field"
            }
        }
        val after = carToItem(next)
        val set = mutableListOf<String>()
        val remove = mutableListOf<String>()
        for (field in fields) {
            val value = after[field]
            if (before[field] == value) continue
            if (value == null) {
                remove += "#$field"
            } else {
                values[":new_$field"] = value
                set += "#$field = :new_$field"
            }
        }
        // 상세는 조회하지 않았다. 재등장·매물 번호 변경에만 명시적으로 제거한다.
        val clearDetail = next.isActive && (!before.getValue("isActive").bool() || before["detailPageNum"] != after["detailPageNum"])
        val names = fields.associateByTo(mutableMapOf()) { "#$it" }
        if (clearDetail) {
            remove += "#detail"
            names["#detail"] = "detail"
        }
        val expression = "SET " + set.joinToString() + if (remove.isEmpty()) "" else " REMOVE " + remove.joinToString()
        client.updateItem {
            it
                .tableName(table)
                .key(mapOf("carNumber" to before.getValue("carNumber")))
                .conditionExpression(condition)
                .updateExpression(expression)
                .expressionAttributeNames(names)
                .expressionAttributeValues(values)
        }
    }
}
