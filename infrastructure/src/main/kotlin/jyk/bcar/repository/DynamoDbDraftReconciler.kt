package jyk.bcar.repository

import jyk.bcar.domain.Car
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.slf4j.LoggerFactory
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.ScanRequest
import java.nio.charset.Charset
import kotlin.time.TimeSource

private typealias DraftItem = Map<String, AttributeValue>

private val draftFields = listOf("title", "company", "detailPageNum", "agency", "seller", "sellerPhone", "price", "isActive")
private val assignmentFields = listOf("uploadStatus", "assignedUserId", "assignedAt", "targetSite")
private val projection = listOf("carNumber") + draftFields + assignmentFields
private val projectionNames = projection.associateBy { "#$it" }
private val projectionExpression = projectionNames.keys.joinToString(", ")
private val legacyEncoding = Charset.forName("EUC-KR")

private fun legacyDamagedKey(number: String) = String(number.toByteArray(Charsets.UTF_8), legacyEncoding)

/** 한 번의 수집에만 사용한다. 전체 Scan이 끝나기 전에는 차량을 저장하지 않는다. */
internal class DynamoDbDraftReconciler(
    private val client: DynamoDbClient,
    private val table: String,
    private val repairEncoding: Boolean = false,
) {
    private val logger = LoggerFactory.getLogger(this::class.java)
    private var retries = 0
    private var conflicts = 0

    suspend fun reconcile(collected: Map<String, Car>): Int {
        require(
            collected.isNotEmpty() &&
                collected.all { (key, car) ->
                    key == car.carNumber && key.isNotBlank() && !key.startsWith("_") && '\uFFFD' !in key
                },
        ) { "Invalid draft snapshot" }
        val started = TimeSource.Monotonic.markNow()
        var active = 0
        var retained = 0
        val damaged = mutableMapOf<String, String>()
        val alreadyRestored = mutableMapOf<String, String>()
        val remaining = collected.keys.toMutableSet()
        val changes = mutableListOf<Change>()
        var pages = 0
        var scanned = 0
        var request = ScanRequest
            .builder()
            .tableName(table)
            .consistentRead(true)
            .projectionExpression(projectionExpression)
            .expressionAttributeNames(projectionNames)
            .build()
        while (true) {
            val page = client.scanChecked(request) { attempt ->
                retries++
                logger.warn("Draft scan checksum mismatch: page=${pages + 1}, retry=$attempt")
            }
            pages++
            for (item in page.items()) {
                val number = item.getValue("carNumber").s()
                if (number.startsWith("_")) continue
                scanned++
                remaining.remove(number)
                val fresh = collected[number]
                val old = itemToCar(item)
                if (old.isActive) {
                    active++
                    if (fresh?.detailPageNum == old.detailPageNum) {
                        retained++
                        if (repairEncoding) alreadyRestored[number] = old.detailPageNum
                    }
                    if ('\uFFFD' in number) damaged[number] = old.detailPageNum
                }
                val next = Car.reconcileDraft(old, fresh) ?: continue
                changes += Change(item, next)
            }
            if (page.lastEvaluatedKey().isEmpty()) break
            request = request.toBuilder().exclusiveStartKey(page.lastEvaluatedKey()).build()
        }
        val inactive = changes.count { !it.next.isActive }
        val recovered = if (repairEncoding) recoveryKeys(changes, damaged, collected) else emptySet()
        // A retry after interruption can see both the reactivated key and its
        // still-active damaged alias. Count this pair only once for coverage.
        val aliases = alreadyRestored.count { (number, id) -> damaged[legacyDamagedKey(number)] == id }
        val baseline = active - aliases
        if (repairEncoding) {
            check(damaged.isNotEmpty() && recovered.size + retained >= baseline * 0.90) {
                "Encoding repair lacks enough verified listing matches; no writes"
            }
        }
        // Reject a partial crawl or a mass identity change before the very first insert.
        check(active < 100 || retained + recovered.size >= baseline * 0.75) {
            "Unsafe draft turnover: active=$active retained=$retained verified=${recovered.size}; no writes"
        }
        logger.info("Draft identity check: active={} retained={} damaged={} recovered={}", active, retained, damaged.size, recovered.size)
        logger.info(
            "Draft scan completed: pages=$pages, retries=$retries, scanned=$scanned, unique=${collected.size}, " +
                "new=${remaining.size}, updated=${changes.size - inactive}, deactivated=$inactive, elapsed=${started.elapsedNow()}",
        )
        val writing = TimeSource.Monotonic.markNow()
        for (number in remaining) {
            val fresh = collected.getValue(number)
            save(Change(null, fresh.copy(isActive = true, detail = null)))
        }
        // Keep evidence of the damaged keys until the healthy rows have been updated.
        for (change in changes) {
            if (change.next.isActive) save(change, change.next.carNumber in recovered)
        }
        for (change in changes) if (!change.next.isActive) save(change)
        logger.info("Draft writes completed: conflicts=$conflicts, elapsed=${writing.elapsedNow()}")
        return remaining.size + changes.size
    }

    /**
     * The authoritative key is the complete plate on a newly fetched page.
     * The lossy transformation only corroborates the incident. Never reverse it
     * or transfer a detail between records. Ordinary reappearances still clear detail.
     */
    private fun recoveryKeys(
        changes: List<Change>,
        damaged: Map<String, String>,
        collected: Map<String, Car>,
    ): Set<String> {
        val occurrences = collected.values.groupingBy { it.detailPageNum }.eachCount()
        return changes.mapNotNullTo(mutableSetOf()) { (before, fresh) ->
            if (!fresh.isActive || before == null || before.getValue("isActive").bool()) return@mapNotNullTo null
            val old = itemToCar(before)
            val id = fresh.detailPageNum
            if (old.carNumber != fresh.carNumber ||
                id.isBlank() ||
                old.detailPageNum != id ||
                occurrences[id] != 1 ||
                old.title != fresh.title ||
                old.agency != fresh.agency ||
                old.seller != fresh.seller
            ) {
                return@mapNotNullTo null
            }
            val damagedKey = legacyDamagedKey(fresh.carNumber)
            fresh.carNumber.takeIf { damaged[damagedKey] == id }
        }
    }

    private suspend fun save(change: Change, keepDetail: Boolean = false) {
        currentCoroutineContext().ensureActive()
        val (before, next) = change
        try {
            if (before == null) {
                client.putItem {
                    it.tableName(table).item(carToItem(next)).conditionExpression("attribute_not_exists(carNumber)")
                }
            } else {
                update(before, next, keepDetail)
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

    private fun update(before: DraftItem, next: Car, keepDetail: Boolean = false) {
        val fields = if (next.isActive) draftFields else draftFields + assignmentFields
        val values = mutableMapOf<String, AttributeValue>()
        var condition = fields.joinToString(" AND ") { field ->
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
        val clearDetail = next.isActive &&
            ((!before.getValue("isActive").bool() && !keepDetail) || before["detailPageNum"] != after["detailPageNum"])
        val names = fields.associateByTo(mutableMapOf()) { "#$it" }
        if (clearDetail) {
            remove += "#detail"
            names["#detail"] = "detail"
        } else if (before["agency"] != after["agency"]) {
            // DynamoDB rejects a nested REMOVE when no detail exists. Only read the marker on transfers.
            val marked = client
                .getItem {
                    it
                        .tableName(table)
                        .key(mapOf("carNumber" to before.getValue("carNumber")))
                        .consistentRead(true)
                        .projectionExpression("#detail.ownDealer")
                        .expressionAttributeNames(mapOf("#detail" to "detail"))
                }.item()["detail"]
                ?.m()
                ?.containsKey("ownDealer") == true
            names["#detail"] = "detail"
            if (marked) {
                condition += " AND attribute_exists(#detail.ownDealer)"
                remove += "#detail.ownDealer"
            } else {
                condition += " AND attribute_not_exists(#detail.ownDealer)"
            }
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
