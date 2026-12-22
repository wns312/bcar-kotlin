package jyk.bcar.repository

import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail

interface CarRepository {
    /** DynamoDB 병렬 Scan 세그먼트. 여러 배치 잡이 테이블을 서로소로 나눠 읽을 때 사용 */
    suspend fun findAll(segment: Int = 0, totalSegments: Int = 1): List<Car>

    suspend fun findActive(segment: Int = 0, totalSegments: Int = 1): List<Car> =
        findAll(segment, totalSegments).filter { it.isActive }

    /** assignedUserId GSI Query. 비활성 차량도 포함된다 */
    suspend fun findByAssignedUser(userId: String): List<Car>

    suspend fun saveAll(cars: List<Car>)

    /** Refresh options, liens and dealer attribution for the same, still active listing. */
    suspend fun refreshDisclosures(car: Car, observed: CarDetail): Boolean

    suspend fun saveCollectedDetails(cars: List<Car>) = saveAll(cars)
}
