package jyk.bcar.asset

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.slf4j.LoggerFactory
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.ReturnValuesOnConditionCheckFailure
import java.time.Clock
import kotlin.random.Random

/** Paces requests and shares the source pause across all workers. */
class DynamoDbAssetRequestGate(
    private val client: DynamoDbClient,
    private val tableName: String,
    private val clock: Clock = Clock.systemUTC(),
    kind: AssetCollectionKind = AssetCollectionKind.PHOTOS,
    detailSource: CarmodooAssetSite? = null,
    private val allowWorkerPacing: Boolean = false,
    private val carmodooImages: Boolean = false,
) {
    private val logger = LoggerFactory.getLogger(javaClass)
    private val workerMutex = Mutex()
    private var workerNextRequestAt = 0L
    private var canReadWorkerControl = true
    private val key = mapOf(
        "listingId" to AttributeValue.fromS(
            if (carmodooImages) {
                require(detailSource == null && kind == AssetCollectionKind.PHOTOS)
                "asset-request-gate:carmodoo:images"
            } else if (detailSource != null) {
                "asset-request-gate:${detailSource.sourceKey}"
            } else {
                when (kind) {
                    AssetCollectionKind.PHOTOS -> "asset-request-gate:thebestcar"
                    AssetCollectionKind.INSPECTION_REPORT -> "asset-request-gate:inspection:carmodoo"
                }
            },
        ),
        "referenceId" to AttributeValue.fromS("source"),
    )

    // Only an explicitly provisioned, separate image origin can use this control. Leave
    // primary, mirror and inspection requests (including redirect hops) on their own controls.
    private val images by lazy {
        DynamoDbAssetRequestGate(client, tableName, clock, allowWorkerPacing = allowWorkerPacing, carmodooImages = true)
    }

    internal suspend fun forHost(host: String): DynamoDbAssetRequestGate {
        if (host != "image.carmodoo.com" || key.getValue("listingId").s() != "asset-request-gate:thebestcar") return this
        val control = withContext(Dispatchers.IO) {
            client
                .getItem {
                    it
                        .tableName(tableName)
                        .key(images.key)
                        .projectionExpression("requestIntervalMs, pausedStatus")
                        .consistentRead(true)
                }.item()
        }
        rejectIfPaused(control["pausedStatus"])
        if ("requestIntervalMs" !in control) return this
        val interval = control.getValue("requestIntervalMs").n()?.toLongOrNull()
        check(interval != null && interval in 250L..10_000L) { "Invalid image source pacing" }
        return images
    }

    suspend fun acquire() {
        if (allowWorkerPacing && acquireWorkerPermit()) return
        while (true) {
            val retryIn = withContext(Dispatchers.IO) { tryAcquire() } ?: return
            delay(retryIn + Random.nextLong(25, 100))
        }
    }

    private suspend fun acquireWorkerPermit(): Boolean = workerMutex.withLock {
        if (!canReadWorkerControl) return@withLock false
        val wait = workerNextRequestAt - clock.millis()
        if (wait > 0) delay(wait)
        val control = try {
            withContext(Dispatchers.IO) {
                client
                    .getItem {
                        it
                            .tableName(tableName)
                            .key(key)
                            .projectionExpression("pausedStatus, workerRequestIntervalMs")
                            .consistentRead(true)
                    }.item()
            }
        } catch (error: DynamoDbException) {
            if (error.awsErrorDetails()?.errorCode() != "AccessDeniedException") throw error
            canReadWorkerControl = false
            logger.warn("Cannot read asset worker pacing controls. Using the shared request gate for this worker.")
            return@withLock false
        }
        rejectIfPaused(control["pausedStatus"])
        val configuredInterval = control["workerRequestIntervalMs"] ?: return@withLock false
        val interval = configuredInterval.n()?.toLongOrNull()
        check(interval != null && interval in 250L..10_000L) {
            "Worker request interval must be between 250 and 10000 milliseconds"
        }
        workerNextRequestAt = clock.millis() + interval
        true
    }

    suspend fun pauseOn(failure: AssetSourceHttpException) {
        if (failure is AssetSourcePausedException || (failure.status != 403 && failure.status != 429)) return
        withContext(NonCancellable + Dispatchers.IO) {
            client.updateItem {
                it
                    .tableName(tableName)
                    .key(key)
                    .updateExpression("SET pausedStatus = if_not_exists(pausedStatus, :status), pausedAt = if_not_exists(pausedAt, :now)")
                    .expressionAttributeValues(
                        mapOf(
                            ":status" to AttributeValue.fromN(failure.status.toString()),
                            ":now" to AttributeValue.fromS(clock.instant().toString()),
                        ),
                    )
            }
        }
    }

    private fun tryAcquire(): Long? {
        val now = clock.millis()
        return try {
            client.updateItem {
                it
                    .tableName(tableName)
                    .key(key)
                    .updateExpression("SET nextRequestAt = :now + if_not_exists(requestIntervalMs, :defaultInterval)")
                    .conditionExpression(
                        "attribute_not_exists(pausedStatus) AND (attribute_not_exists(nextRequestAt) OR nextRequestAt <= :now) " +
                            "AND (attribute_not_exists(requestIntervalMs) OR requestIntervalMs BETWEEN :minInterval AND :maxInterval)",
                    ).expressionAttributeValues(
                        mapOf(
                            ":now" to AttributeValue.fromN(now.toString()),
                            ":defaultInterval" to AttributeValue.fromN("1000"),
                            ":minInterval" to AttributeValue.fromN("250"),
                            ":maxInterval" to AttributeValue.fromN("10000"),
                        ),
                    ).returnValuesOnConditionCheckFailure(ReturnValuesOnConditionCheckFailure.ALL_OLD)
            }
            null
        } catch (ex: ConditionalCheckFailedException) {
            val old = ex.item()
            rejectIfPaused(old["pausedStatus"])
            old["requestIntervalMs"]?.let { interval ->
                val value = interval.n()?.toLongOrNull()
                check(value != null && value in 250L..10000L) {
                    "Source request interval must be between 250 and 10000 milliseconds"
                }
            }
            val next = checkNotNull(old["nextRequestAt"]?.n()?.toLong()) { "Source permit state unavailable" }
            (next - clock.millis()).coerceAtLeast(1)
        }
    }

    private fun rejectIfPaused(status: AttributeValue?) {
        status?.n()?.toInt()?.let { throw AssetSourcePausedException(it) }
    }
}
