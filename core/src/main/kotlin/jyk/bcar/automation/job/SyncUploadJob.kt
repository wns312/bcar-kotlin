package jyk.bcar.automation.job

import jyk.bcar.automation.job.result.SyncUploadResult
import jyk.bcar.domain.Car
import jyk.bcar.domain.CarCategory
import jyk.bcar.domain.CarClassifier
import jyk.bcar.domain.TargetAdminUser
import jyk.bcar.domain.UploadStatus
import jyk.bcar.policy.UploadPolicy
import jyk.bcar.port.TargetCarSession
import jyk.bcar.port.TargetCarSite
import jyk.bcar.port.UploadQuotaExhausted
import jyk.bcar.repository.CarRepository
import jyk.bcar.repository.CategoryTreeRepository
import jyk.bcar.repository.UserRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.slf4j.LoggerFactory
import java.time.Duration
import java.time.Instant

/**
 * 유저 한 명의 매물을 사이트와 맞춘다. 사이트 부하 때문에 한 번에 한 명씩만 돌고,
 * 다음 유저는 JobChainDecider가 이 결과를 보고 제출한다.
 */
class SyncUploadJob(
    private val site: TargetCarSite,
    private val userRepository: UserRepository,
    private val carRepository: CarRepository,
    private val categoryTreeRepository: CategoryTreeRepository,
    private val uploadPolicy: UploadPolicy,
    private val options: SyncUploadOptions,
) : AutomationJob<SyncUploadResult> {
    private val logger = LoggerFactory.getLogger(this::class.java)

    override val name: String = "sync-upload"

    private data class Outcome(
        val onSite: Int,
        val removed: Int,
        val released: Int,
        val upload: UploadOutcome,
    )

    private data class UploadOutcome(
        val uploaded: Int = 0,
        val failed: Int = 0,
        /** 계정의 무료 등록 한도가 끝났다. 남은 차량은 건드리지 않고 잡을 실패로 끝낸다 */
        val exhausted: Boolean = false,
    )

    override suspend fun execute(): SyncUploadResult = withContext(Dispatchers.IO) {
        val users = userRepository.findAllTargetAdminUsers()
        val userId = options.userId
        val index = users.indexOfFirst { it.id == userId }
        // 시트에 없는 유저를 동기화하면 그 계정 매물을 통째로 지우게 된다
        check(index >= 0) { "Unknown --user '$userId'. Sheet has ${users.size} users." }

        val user = users[index]
        val previewCarNumber = options.archivePreviewCarNumber
        val preview = previewCarNumber != null
        val pilotListingId = options.archivePilotListingId
        val pilot = pilotListingId != null
        require(!pilot || preview) { "An R2 registration pilot requires a selected car number." }
        val delete = options.delete && !preview
        val nextUserId = if (preview) null else users.getOrNull(index + 1)?.id
        val cars = carRepository.findByAssignedUser(user.id)
        val expected = cars.filter { it.uploadStatus != UploadStatus.NEEDS_REMOVAL }
        logger.info(
            "Syncing ${user.id} (${user.targetSite}): 할당 ${cars.size}대, 사이트에 있어야 할 ${expected.size}대, delete=$delete",
        )

        val submit = pilot || options.submit && !preview
        val limit = options.limit
        val now = Instant.now()

        val outcome = try {
            site.withSession(user) { session ->
                val synced = session.synchronize(
                    expected = expected.mapTo(HashSet()) { it.carNumber },
                    delete = delete,
                )
                val updates = cars.mapNotNull {
                    it.syncedWith(onSite = it.carNumber in synced.found, now = now, paid = it.carNumber in synced.paid)
                }
                if (!preview) carRepository.saveAll(updates)

                val byNumber = updates.associateBy { it.carNumber }
                val pending = cars
                    .map { byNumber[it.carNumber] ?: it }
                    .filter { it.isUploadable(uploadPolicy.maxAttempts) }
                    .filter {
                        val detail = it.detail ?: return@filter false
                        val checked = detail.disclosureCheckedAt ?: return@filter false
                        detail.hasSeizure != null && detail.hasMortgage != null && checked in now.minus(Duration.ofDays(7))..now
                    }.filter { previewCarNumber == null || it.carNumber == previewCarNumber }
                    .filter { pilotListingId == null || it.detailPageNum == pilotListingId }
                    .take(limit)
                val uploaded = upload(session, user, pending, submit, persist = submit && !preview, freeOnly = pilot)
                if (pilot && uploaded.uploaded == 1) {
                    val carNumber = checkNotNull(previewCarNumber)
                    val verified = session.synchronize(expected = setOf(carNumber), delete = false)
                    check(carNumber in verified.found && carNumber !in verified.paid) {
                        "The free registration could not be confirmed for $carNumber. Check the site before retrying."
                    }
                }
                Outcome(synced.found.size, synced.deleted.size, updates.count { it.assignedUserId == null }, uploaded)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // 체인은 decider가 이어준다. 이 잡은 실패로 끝나 Batch 상태에 남는다
            logger.error("Sync failed for ${user.id}", e)
            return@withContext SyncUploadResult(
                userId = user.id,
                nextUserId = nextUserId,
                success = false,
                message = "user=${user.id} failed: ${e.message}",
            )
        }

        if (preview) {
            val previewed = outcome.upload.uploaded == 1
            val label = if (pilot) "R2 registration pilot" else "R2 form preview"
            return@withContext SyncUploadResult(
                userId = user.id,
                onSite = outcome.onSite,
                uploaded = if (pilot) outcome.upload.uploaded else 0,
                failed = outcome.upload.failed,
                success = previewed,
                message = if (previewed) {
                    "$label completed for $previewCarNumber"
                } else {
                    "$label failed for $previewCarNumber. Check vehicle eligibility and form logs."
                },
            )
        }

        SyncUploadResult(
            userId = user.id,
            nextUserId = nextUserId,
            onSite = outcome.onSite,
            removed = outcome.removed,
            released = outcome.released,
            uploaded = outcome.upload.uploaded,
            failed = outcome.upload.failed,
            success = !outcome.upload.exhausted,
            message = "user=${user.id} onSite=${outcome.onSite} removed=${outcome.removed} released=${outcome.released} " +
                "uploaded=${outcome.upload.uploaded} failed=${outcome.upload.failed}" +
                if (outcome.upload.exhausted) " — 무료 등록 한도 소진" else "",
        )
    }

    /** 한 대씩 올리고 결과를 바로 저장한다 — 중간에 죽어도 올린 것만큼은 남는다 */
    private suspend fun upload(
        session: TargetCarSession,
        user: TargetAdminUser,
        cars: List<Car>,
        submit: Boolean,
        persist: Boolean,
        freeOnly: Boolean,
    ): UploadOutcome {
        if (cars.isEmpty()) return UploadOutcome()
        val tree = categoryTreeRepository.findCategoryTree()
        if (tree == null) {
            logger.error("No category tree. collect-category를 먼저 돌려야 한다")
            return UploadOutcome(failed = cars.size)
        }
        val classifier = CarClassifier(tree)

        suspend fun save(car: Car) {
            if (persist) carRepository.saveAll(listOf(car))
        }

        var uploaded = 0
        var failed = 0
        for (car in cars) {
            val source = classifier.classify(car)
            if (source == null) {
                logger.warn("분류 불가: ${car.carNumber} ${car.company} ${car.title}")
                save(car.markFailed("분류 불가"))
                failed++
                continue
            }
            try {
                save(car.markUploading())
                session.upload(
                    source = source,
                    price = car.price + uploadPolicy.marginFor(car.price, CarCategory.of(car)),
                    comment = uploadPolicy.comment,
                    submit = submit,
                    freeOnly = freeOnly,
                )
                save(car.markUploaded(Instant.now()))
                uploaded++
                val action = if (submit) "올림" else "폼 작성"
                logger.info("$action $uploaded/${cars.size}: ${car.carNumber} ${car.title}")
            } catch (e: CancellationException) {
                throw e
            } catch (e: UploadQuotaExhausted) {
                // 계정이 막힌 것이므로 남은 차량은 PENDING 그대로 두고 다음 launch를 기다린다
                logger.error("${user.id}: ${e.message}. 남은 ${cars.size - uploaded - failed}대는 건너뛴다")
                save(car.cancelUploading())
                return UploadOutcome(uploaded, failed, exhausted = true)
            } catch (e: Exception) {
                logger.warn("업로드 실패: ${car.carNumber} ${car.title} — ${e.message}")
                save(car.markFailed(e.message ?: e::class.simpleName.orEmpty()))
                failed++
            }
        }
        return UploadOutcome(uploaded, failed)
    }
}
