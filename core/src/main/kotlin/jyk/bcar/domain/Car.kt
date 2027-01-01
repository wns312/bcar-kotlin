package jyk.bcar.domain

import java.time.Instant
import java.time.LocalDate

enum class UploadStatus {
    NONE,
    PENDING,

    /** 업로드 잡이 올리는 중. assign이 건드리면 올리던 매물이 목록에서 사라진다 */
    UPLOADING,
    UPLOADED,
    FAILED,

    /** 대상 사이트에 올라가 있는데 소스에서 사라짐. 업로드 잡이 내려야 한다 */
    NEEDS_REMOVAL,
}

data class Car(
    val carNumber: String,
    val title: String,
    val company: String,
    val detailPageNum: String,
    val agency: String,
    val seller: String,
    val sellerPhone: String,
    val price: Int,
    val isActive: Boolean = true,
    val detail: CarDetail? = null,
    /** 상세 파싱 실패 사유. 다음 수집이 성공하면 비워진다 */
    val detailError: String? = null,
    val assignedUserId: String? = null,
    val assignedAt: Instant? = null,
    val targetSite: String? = null,
    val uploadStatus: UploadStatus = UploadStatus.NONE,
    val uploadedAt: Instant? = null,
    val uploadError: String? = null,
    /** 연속 업로드 실패 횟수. 한도에 닿으면 더 시도하지 않는다 */
    val uploadAttempts: Int = 0,
    /** 대상 사이트 매물 ID */
    val externalId: String? = null,
    /** 대상 사이트에서 유료 상품이 걸린 매물. 관리 대상이 아니다 — 할당 자리로 세지 않고, 올리거나 내리지도 않는다 */
    val paid: Boolean = false,
) {
    fun assignTo(user: TargetAdminUser, now: Instant): Car =
        copy(assignedUserId = user.id, assignedAt = now, targetSite = user.targetSite, uploadStatus = UploadStatus.PENDING)

    /** 올리는 동안만 UPLOADING — 중간에 멈춰도 남은 차량이 이 상태로 묶이지 않는다 */
    fun markUploading(): Car = copy(uploadStatus = UploadStatus.UPLOADING)

    /** 차가 아니라 계정 사정으로 못 올렸다. 다음 launch에 다시 시도한다 */
    fun cancelUploading(): Car = copy(uploadStatus = UploadStatus.PENDING)

    /** 실패 횟수가 한도에 닿은 차는 폼이 받아주지 않는 차라 매 실행 자리만 먹는다 */
    fun isUploadable(maxAttempts: Int): Boolean =
        isActive &&
            !paid &&
            (uploadStatus == UploadStatus.PENDING || uploadStatus == UploadStatus.FAILED) &&
            uploadAttempts < maxAttempts

    fun markUploaded(now: Instant): Car =
        copy(uploadStatus = UploadStatus.UPLOADED, uploadedAt = now, uploadError = null, uploadAttempts = 0)

    fun markFailed(reason: String): Car =
        copy(uploadStatus = UploadStatus.FAILED, uploadError = reason, uploadAttempts = uploadAttempts + 1)

    /**
     * 대상 사이트를 훑은 결과를 반영한다. 사이트가 원천이라 관리자가 손으로 올리거나 내린 것도 여기서 들어온다.
     * 바뀐 게 없으면 null.
     */
    fun syncedWith(onSite: Boolean, now: Instant, paid: Boolean = false): Car? {
        if (paid) return if (this.paid) null else copy(paid = true)
        // 유료 기간이 끝나 무료 매물로 돌아왔다
        if (this.paid) return copy(paid = false).let { it.syncedWith(onSite, now) ?: it }
        return when {
            onSite && uploadStatus == UploadStatus.UPLOADED -> null
            onSite -> markUploaded(now)
            uploadStatus == UploadStatus.NEEDS_REMOVAL -> release()
            // 실패 이력은 그대로 둔다 — PENDING으로 되돌리면 재시도 가드가 무의미해진다
            uploadStatus == UploadStatus.FAILED || uploadStatus == UploadStatus.PENDING -> null
            else -> copy(uploadStatus = UploadStatus.PENDING, uploadedAt = null)
        }
    }

    /** 소스에서 사라진 차. 올라가 있으면 내려야 하고, 아직 안 올라갔으면 할당을 비워 쿼터를 돌려준다 */
    fun deactivate(): Car =
        when (uploadStatus) {
            UploadStatus.UPLOADED -> copy(isActive = false, uploadStatus = UploadStatus.NEEDS_REMOVAL)
            // 업로드 중이거나 이미 내리기로 한 차는 업로드 잡이 정리한다
            UploadStatus.UPLOADING, UploadStatus.NEEDS_REMOVAL -> copy(isActive = false)
            else -> release().copy(isActive = false)
        }

    /** 올라가 있는 차는 내릴 때까지 할당 정보를 유지한다 */
    fun release(): Car =
        if (uploadStatus == UploadStatus.UPLOADED) {
            copy(uploadStatus = UploadStatus.NEEDS_REMOVAL)
        } else {
            copy(assignedUserId = null, assignedAt = null, targetSite = null, uploadStatus = UploadStatus.NONE)
        }

    private fun withDraftOf(fresh: Car): Car =
        copy(
            title = fresh.title,
            company = fresh.company,
            detailPageNum = fresh.detailPageNum,
            agency = fresh.agency,
            seller = fresh.seller,
            sellerPhone = fresh.sellerPhone,
            price = fresh.price,
        )

    companion object {
        /**
         * 수집 스냅샷과 저장 상태를 비교해 실제로 바뀐 차량만 돌려준다.
         * 스냅샷에 없는 활성 차량은 비활성화(할당은 deactivate 규칙에 따라 정리), 있는 차량은 draft 필드를 갱신하고 기존 detail·할당 상태는 유지.
         * 재등장하거나 원천 매물 번호가 바뀐 차량은 detail을 비워 재수집 대상으로 만든다.
         */
        fun reconcile(existing: List<Car>, collected: List<Car>): List<Car> {
            val existingByNumber = existing.associateBy { it.carNumber }
            val collectedByNumber = collected.associateBy { it.carNumber }

            val upserts = collectedByNumber.values.mapNotNull { fresh ->
                reconcileDraft(existingByNumber[fresh.carNumber], fresh)
            }
            val deactivated = existingByNumber.values
                .filter { it.carNumber !in collectedByNumber }
                .mapNotNull { reconcileDraft(it, null) }

            return upserts + deactivated
        }

        /** 한 차량의 목록 변경만 계산한다. 상세를 읽지 않은 경우에도 변경 판정은 같다. */
        fun reconcileDraft(old: Car?, fresh: Car?): Car? {
            if (fresh == null) return old?.takeIf { it.isActive }?.deactivate()
            val keptDetail = old?.detail?.takeIf { old.isActive && old.detailPageNum == fresh.detailPageNum }
            val detail = if (keptDetail?.ownDealer != null && old.agency != fresh.agency) keptDetail.copy(ownDealer = null) else keptDetail
            return (old?.withDraftOf(fresh) ?: fresh).copy(isActive = true, detail = detail).takeIf { it != old }
        }
    }
}

/** 사이트 분류에 제조사로 없고 현대 밑 모델로만 있다 — company는 "현대"로 들어온다 */
private const val GENESIS = "제네시스"

/** 리스 계약 기간. 이보다 오래된 차는 표시가가 월 납입금일 이유가 없다 */
private const val RECENT_YEARS = 6

/** 최근 연식 수입차·제네시스가 이 값 아래일 수 없다 (만원) */
private const val LEASE_PRICE_CEILING = 500

/**
 * 소스가 리스·렌트라고 적지 않은 채 월 납입금을 `price`로 보낸 매물.
 * 2026-09-25 상세 원문 확인: 이 부류 7건에는 "리스"·"렌트"·"승계" 표기가 아예 없어
 * [jyk.bcar.automation.job.act.sources.detail.DetailExtractor]의 텍스트 판정으로는 걸러지지 않는다.
 *
 * 진짜 싼 최근 매물(쎄보C EV·다니고 같은 초소형 전기차, 캠핑트레일러)은 전부 국산이라 걸리지 않는다.
 *
 * ponytail: 가격 휴리스틱이라 사고 이력이 심한 최근 수입차도 같이 빠진다.
 * 소스가 리스 여부를 주기 시작하면 텍스트 판정으로 옮기고 이걸 지운다
 */
fun Car.hasLeasePrice(detail: CarDetail, thisYear: Int = LocalDate.now().year): Boolean {
    val modelYear = detail.modelYear.take(4).toIntOrNull() ?: return false
    if (thisYear - modelYear > RECENT_YEARS) return false
    if (price >= LEASE_PRICE_CEILING) return false
    return CarCategory.of(this) == CarCategory.IMPORTED || GENESIS in title
}

// Refreshed disclosures can come from a different mirror than the archived photos.
data class OptionEvidence(
    val source: String,
    val checked: Int,
    val unchecked: Int,
)

data class CarDetail(
    val category: String,
    val displacement: Int,
    val modelYear: String,
    val mileage: Int,
    val color: String,
    val gearBox: String,
    val fuelType: String,
    val presentationNumber: String,
    val hasAccident: String,
    val registerNumber: String,
    val presentationsDate: String,
    val hasSeizure: Boolean?,
    val hasMortgage: Boolean?,
    val carCheckSrc: String,
    val images: List<String>,
    val sourceKey: String? = null,
    val tradeType: String? = null,
    val sellingDealer: String? = null,
    val options: List<String> = emptyList(),
    // Older rows may have defaulted unreadable lien values to false.
    val disclosureCheckedAt: Instant? = null,
    // 원본 목록과 판매상사에서 동시에 확인한 자사 상호. 수집처의 매매유형은 별도 보존한다.
    val ownDealer: String? = null,
    val optionEvidence: OptionEvidence? = null,
)

fun CarDetail.withDealerMatch(car: Car, dealer: String?): CarDetail {
    val name = dealer.orEmpty().filterNot(Char::isWhitespace)
    val matched = name.isNotEmpty() &&
        car.isActive &&
        car.carNumber.isNotBlank() &&
        car.detailPageNum.isNotEmpty() &&
        car.detailPageNum.all { it in '0'..'9' } &&
        registerNumber.trim() == car.detailPageNum &&
        presentationNumber.any { it in '0'..'9' } &&
        (tradeType == "매매알선" || tradeType == "직접매도") &&
        car.agency.filterNot(Char::isWhitespace) == name &&
        sellingDealer?.filterNot(Char::isWhitespace) == name
    return copy(ownDealer = name.takeIf { matched })
}
