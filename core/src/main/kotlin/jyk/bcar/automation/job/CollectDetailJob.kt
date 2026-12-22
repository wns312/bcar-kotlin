package jyk.bcar.automation.job

import jyk.bcar.automation.job.result.CollectDetailResult
import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail
import jyk.bcar.domain.hasLeasePrice
import jyk.bcar.domain.withDealerMatch
import jyk.bcar.policy.DetailCollectionPolicy
import jyk.bcar.port.DetailCarSource
import jyk.bcar.port.DetailFallbackPaused
import jyk.bcar.port.DetailSourceUnavailable
import jyk.bcar.port.TakeoverListing
import jyk.bcar.repository.CarRepository
import jyk.bcar.repository.PipelineControlRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.slf4j.LoggerFactory
import java.time.Duration
import java.time.Instant

/**
 * 한 구간의 활성 차량 상세를 수집한다. 요청이 실패하면 남은 건수를 결과로 돌려주고
 * 후속 잡(같은 구간, hop+1) 제출은 JobChainDecider에 맡긴다.
 */
class CollectDetailJob(
    private val carRepository: CarRepository,
    private val pipelineControl: PipelineControlRepository,
    private val options: DetailCollectionOptions,
    private val policy: DetailCollectionPolicy,
    private val source: DetailCarSource,
    private val ownDealer: String? = null,
) : AutomationJob<CollectDetailResult> {
    private val logger = LoggerFactory.getLogger(this::class.java)

    override val name: String = "collect-detail"

    override suspend fun execute(): CollectDetailResult = withContext(Dispatchers.IO) {
        val shards = options.shards
        val shard = options.shard
        val hop = options.hop
        val idle = options.idle
        logger.info("Collecting detail cars. shard=$shard/$shards hop=$hop idle=$idle")

        if (pipelineControl.isDetailCollectionStopped()) {
            logger.warn("Detail collection stopped by _control.stopDetail")
            return@withContext CollectDetailResult(shard, shards, hop, remaining = 0, stopped = true, message = "stopped")
        }

        val active = carRepository.findActive(segment = shard, totalSegments = shards)
        if (options.disclosuresOnly) {
            val count = refreshDisclosures(active)
            return@withContext CollectDetailResult(shard, shards, hop, 0, message = "shard=$shard/$shards refreshed=$count")
        }
        val cars = active.filter { it.detail == null }
        var done = 0
        var deferred = 0
        var blocked = false

        // 차단 시 마지막 청크를 통째로 잃지 않도록 작게 저장
        for (chunk in cars.chunked(5)) {
            val updates = mutableListOf<Car>()
            for (car in chunk) {
                val parsed = try {
                    collectDetail(car)
                } catch (_: DetailFallbackPaused) {
                    deferred++
                    continue
                } catch (e: DetailSourceUnavailable) {
                    logger.warn("Blocked after $done cars: ${e.message}")
                    blocked = true
                    break
                }
                done++
                // 파싱 실패 = 페이지가 없거나 바뀜. 비활성으로 내려 다음 hop이 같은 걸 또 긁지 않게. 목록에 다시 나오면 reconcile이 되살림
                updates += when (parsed) {
                    is ParsedDetail.Ok -> car.copy(detail = parsed.detail, detailError = null)
                    is ParsedDetail.Failed -> car.copy(isActive = false, detailError = parsed.reason)
                    // 이미 올라가 있으면 내려야 하므로 deactivate 규칙을 태운다
                    // ponytail: 소스 목록에 계속 있으면 reconcile이 매 launch 되살려 상세를 다시 긁는다(수십 건 수준).
                    // 비용이 커지면 detailError를 보고 수집 대상에서 빼면 된다
                    is ParsedDetail.Excluded -> car.deactivate().copy(detailError = parsed.reason)
                }
            }
            if (updates.isNotEmpty()) carRepository.saveCollectedDetails(updates)
            logger.info("Details progress: $done/${cars.size}")
            if (blocked) break
            delay(1000)
        }

        val refreshed = if (!blocked && options.disclosureLimit > 0) refreshDisclosures(active) else 0
        val remaining = cars.size - done
        val idleHops = if (done == 0) idle + 1 else 0
        // Deferred listings stay active and are reconsidered on the next scheduled run, not another immediate hop.
        val chainEnded = remaining == deferred || hop >= policy.maxHops || idleHops >= policy.maxIdleHops
        val chainsDone = if (chainEnded) pipelineControl.markDetailChainDone() else 0
        CollectDetailResult(
            shard = shard,
            shards = shards,
            hop = hop,
            remaining = remaining,
            idleHops = idleHops,
            chainEnded = chainEnded,
            chainsDone = chainsDone,
            message = "shard=$shard/$shards hop=$hop done=$done remaining=$remaining blocked=$blocked refreshed=$refreshed " +
                "idleHops=$idleHops chainEnded=$chainEnded chainsDone=$chainsDone/$shards deferred=$deferred",
        )
    }

    // Use the existing per-source request gate after new details. Never enqueue photos, deactivate
    // vehicles or replace a different listing when refreshing the disclosures of an older row.
    private suspend fun refreshDisclosures(active: List<Car>): Int {
        val cutoff = Instant.now().minus(Duration.ofDays(5))
        val due = active.filter { car ->
            val detail = car.detail ?: return@filter false
            detail.presentationNumber.isNotBlank() && detail.disclosureCheckedAt?.isAfter(cutoff) != true
        }
        // Rotate unresolved rows so a bad page cannot pin the same batch indefinitely.
        val batch = due.shuffled().sortedBy { it.detail?.disclosureCheckedAt }.take(options.disclosureLimit)
        var updated = 0
        for ((i, car) in batch.withIndex()) {
            if (i % 5 == 0 && pipelineControl.isDetailCollectionStopped()) break
            val result = try {
                collectDetail(car)
            } catch (_: DetailFallbackPaused) {
                continue
            } catch (_: DetailSourceUnavailable) {
                break
            }
            if (result is ParsedDetail.Ok &&
                result.detail.presentationNumber == car.detail?.presentationNumber &&
                result.detail.disclosureCheckedAt != null &&
                carRepository.refreshDisclosures(car, result.detail)
            ) {
                updated++
            }
            if (i % 5 == 4) delay(1000)
        }
        return updated
    }

    private suspend fun collectDetail(car: Car): ParsedDetail =
        try {
            val detail = source.collect(car)
            if (car.hasLeasePrice(detail)) {
                logger.info("월납입금 가격 제외: ${car.carNumber} ${car.price}만원 ${detail.modelYear} ${car.title}")
                ParsedDetail.Excluded("리스 월납입금으로 보이는 가격")
            } else {
                ParsedDetail.Ok(detail.withDealerMatch(car, ownDealer))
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
