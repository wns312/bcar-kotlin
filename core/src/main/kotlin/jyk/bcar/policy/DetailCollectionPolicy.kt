package jyk.bcar.policy

data class DetailCollectionPolicy(
    val maxHops: Int = 300,
    val maxIdleHops: Int = 5,
    val maxConcurrentRequests: Int = 2,
) {
    init {
        require(maxConcurrentRequests > 0) { "Detail request concurrency must be positive" }
    }
}
