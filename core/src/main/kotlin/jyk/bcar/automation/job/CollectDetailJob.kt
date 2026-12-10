package jyk.bcar.automation.job

import jyk.bcar.automation.job.result.CollectDetailResult
import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail
import jyk.bcar.domain.hasLeasePrice
import jyk.bcar.policy.DetailCollectionPolicy
import jyk.bcar.port.DetailCarSource
import jyk.bcar.port.TakeoverListing
import jyk.bcar.repository.CarRepository
import jyk.bcar.repository.PipelineControlRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.slf4j.LoggerFactory

/**
 * 상세 페이지는 IP당 ~15건에서 차단된다. 잡 하나 = IP 하나 분량: 차단되면 남은 건수를 결과로 돌려주고
 * 후속 잡(같은 shard, hop+1) 제출은 JobChainDecider에 맡긴다.
 */
class CollectDetailJob(
    private val carRepository: CarRepository,
    private val pipelineControl: PipelineControlRepository,
    private val options: DetailCollectionOptions,
    private val policy: DetailCollectionPolicy,
    private val source: DetailCarSource,
) : AutomationJob<CollectDetailResult> {
    private val logger = LoggerFactory.getLogger(this::class.java)

    override val name: String = "collect-detail"

    override suspend fun execute(): CollectDetailResult = withContext(Dispatchers.IO) {
        val shards = options.shards
        val shard = options.shard
        val hop = options.hop
        val idle = options.idle
        logger.info("Collecting detail cars. shard=$shard/$shards hop=$hop idle=$idle concurrency=${policy.maxConcurrentRequests}")

        if (pipelineControl.isDetailCollectionStopped()) {
            logger.warn("Detail collection stopped by _control.stopDetail")
            return@withContext CollectDetailResult(shard, shards, hop, remaining = 0, stopped = true, message = "stopped")
        }

        val cars = carRepository
            .findAll(segment = shard, totalSegments = shards)
            .filter { it.isActive && it.detail == null }
        var done = 0
        var blocked = false

        // 차단 시 마지막 청크를 통째로 잃지 않도록 작게 저장
        for (chunk in cars.chunked(5)) {
            val updates = mutableListOf<Car>()
            for (wave in chunk.chunked(policy.maxConcurrentRequests)) {
                val responses = coroutineScope {
                    wave.map { car -> async { fetchPage(car) } }.awaitAll()
                }
                for ((car, response) in wave.zip(responses)) {
                    val bytes = response.getOrNull() ?: continue
                    done++
                    // 파싱 실패 = 페이지가 없거나 바뀜. 비활성으로 내려 다음 hop이 같은 걸 또 긁지 않게. 목록에 다시 나오면 reconcile이 되살림
                    updates += when (val parsed = parseDetail(car, bytes)) {
                        is ParsedDetail.Ok -> car.copy(detail = parsed.detail, detailError = null)
                        is ParsedDetail.Failed -> car.copy(isActive = false, detailError = parsed.reason)
                        // 이미 올라가 있으면 내려야 하므로 deactivate 규칙을 태운다
                        // ponytail: 소스 목록에 계속 있으면 reconcile이 매 launch 되살려 상세를 다시 긁는다(수십 건 수준).
                        // 비용이 커지면 detailError를 보고 수집 대상에서 빼면 된다
                        is ParsedDetail.Excluded -> car.deactivate().copy(detailError = parsed.reason)
                    }
                }
                val failure = responses.firstNotNullOfOrNull { it.exceptionOrNull() }
                if (failure != null) {
                    logger.warn("Blocked after $done cars: ${failure.message}")
                    blocked = true
                    break
                }
            }
            carRepository.saveCollectedDetails(updates)
            logger.info("Details progress: $done/${cars.size}")
            if (blocked) break
            delay(1000)
        }

        val remaining = cars.size - done
        val idleHops = if (done == 0) idle + 1 else 0
        val chainEnded = remaining == 0 || hop >= policy.maxHops || idleHops >= policy.maxIdleHops
        val chainsDone = if (chainEnded) pipelineControl.markDetailChainDone() else 0
        CollectDetailResult(
            shard = shard,
            shards = shards,
            hop = hop,
            remaining = remaining,
            idleHops = idleHops,
            chainEnded = chainEnded,
            chainsDone = chainsDone,
            message = "shard=$shard/$shards hop=$hop done=$done remaining=$remaining blocked=$blocked " +
                "idleHops=$idleHops chainEnded=$chainEnded chainsDone=$chainsDone/$shards",
        )
    }

    // 응답이 실패하면 같은 묶음에서 받은 페이지까지 저장하고 새 요청을 멈춘다.
    private suspend fun fetchPage(car: Car): Result<ByteArray> =
        try {
            Result.success(source.fetch(car.detailPageNum))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Result.failure(e)
        }

    private suspend fun parseDetail(car: Car, bytes: ByteArray): ParsedDetail =
        try {
            val detail = source.parse(bytes)
            if (car.hasLeasePrice(detail)) {
                logger.info("월납입금 가격 제외: ${car.carNumber} ${car.price}만원 ${detail.modelYear} ${car.title}")
                ParsedDetail.Excluded("리스 월납입금으로 보이는 가격")
            } else {
                ParsedDetail.Ok(detail)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: TakeoverListing) {
            logger.info("승계 매물 제외: ${car.carNumber} (m_no=${car.detailPageNum})")
            ParsedDetail.Excluded(e.message.orEmpty())
        } catch (e: IllegalArgumentException) {
            unparseable(car, e)
        } catch (e: IllegalStateException) {
            unparseable(car, e)
        }

    private fun unparseable(car: Car, e: Exception): ParsedDetail.Failed {
        val reason = e.message ?: e::class.simpleName.orEmpty()
        logger.warn("Unparseable detail for ${car.carNumber} (m_no=${car.detailPageNum}): $reason")
        return ParsedDetail.Failed(reason)
    }
}

private sealed interface ParsedDetail {
    data class Ok(
        val detail: CarDetail,
    ) : ParsedDetail

    data class Failed(
        val reason: String,
    ) : ParsedDetail

    /** 페이지는 멀쩡하지만 올리면 안 되는 차 */
    data class Excluded(
        val reason: String,
    ) : ParsedDetail
}
