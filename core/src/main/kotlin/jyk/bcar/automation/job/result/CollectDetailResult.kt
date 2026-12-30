package jyk.bcar.automation.job.result

enum class DetailOutcome { COMPLETE, DEFERRED, PAUSED, UNAVAILABLE, STOPPED }

data class CollectDetailResult(
    val shard: Int,
    val shards: Int,
    val hop: Int,
    val remaining: Int,
    /** 이번 hop 포함 연속으로 0건 처리한 hop 수. 사이트 장애 시 fuse까지 헛도는 걸 막는다 */
    val idleHops: Int = 0,
    val stopped: Boolean = false,
    /** 이 shard가 더 이어갈 게 없다(처리 완료, 보류, 원천 중지 또는 fuse). 판단은 잡이 한다 — 조건이 두 곳에 흩어지지 않게 */
    val chainEnded: Boolean = false,
    /** 이번 launch에서 끝난 체인 수. shards와 같으면 마지막 */
    val chainsDone: Int = 0,
    override val success: Boolean = true,
    override val message: String? = null,
    /** Business outcome is independent of process success and the assignment barrier. */
    val outcome: DetailOutcome = if (stopped) DetailOutcome.STOPPED else DetailOutcome.COMPLETE,
) : JobResult
