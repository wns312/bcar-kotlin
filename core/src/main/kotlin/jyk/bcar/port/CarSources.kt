package jyk.bcar.port

import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail
import jyk.bcar.domain.CategoryTree
import jyk.bcar.domain.TargetAdminUser

fun interface DraftCarSource {
    suspend fun collect(): List<Car>
}

fun interface DetailCarSource {
    suspend fun collect(car: Car): CarDetail

    /** Per-run counters only. Never include listing data or raw response values. */
    fun drainDiagnostics(): String? = null
}

/** A source request failed and the vehicle should remain eligible for another attempt. */
open class DetailSourceUnavailable(
    message: String,
    cause: Exception,
) : RuntimeException(message, cause)

enum class DetailFailureOrigin { HTTP, GATE }

class DetailHttpFailure(
    val sourceKey: String,
    val status: Int,
    val origin: DetailFailureOrigin,
    val retryAfterPresent: Boolean,
    cause: Exception,
) : DetailSourceUnavailable(
        "$sourceKey detail origin=$origin status=$status retryAfterPresent=$retryAfterPresent",
        cause,
    ) {
    val paused: Boolean get() = origin == DetailFailureOrigin.GATE || status == 403 || status == 429
}

/** Only this listing needs the paused fallback. The shard's assigned source is still available. */
class DetailFallbackPaused(
    val status: Int,
    cause: DetailSourceUnavailable,
) : DetailSourceUnavailable("Fallback detail source paused status=$status", cause)

fun interface CategoryTreeSource {
    suspend fun collect(user: TargetAdminUser): CategoryTree
}

/** 정상 페이지지만 취급 대상이 아닌 승계 매물. */
class TakeoverListing : RuntimeException("리스·렌트 승계 매물")
