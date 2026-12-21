package jyk.bcar.repository

import jyk.bcar.automation.job.AssignCarsJob
import jyk.bcar.automation.job.assign.RatioAssignStrategy
import jyk.bcar.configuration.DynamoDbProperties
import jyk.bcar.domain.Car
import jyk.bcar.domain.CarCategory.DOMESTIC_UNDER_1300
import jyk.bcar.domain.ExcludedAgencies
import jyk.bcar.domain.SourceAdminUser
import jyk.bcar.domain.TargetAdminUser
import jyk.bcar.domain.UploadStatus
import jyk.bcar.policy.AssignPolicy
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.mockito.ArgumentMatchers.any
import org.mockito.Mockito.CALLS_REAL_METHODS
import org.mockito.Mockito.doAnswer
import org.mockito.Mockito.mock
import software.amazon.awssdk.core.exception.SdkClientException
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemResponse
import software.amazon.awssdk.services.dynamodb.model.ScanRequest
import software.amazon.awssdk.services.dynamodb.model.ScanResponse
import kotlin.test.assertFailsWith

class AssignCarsScanTest {
    private val users = listOf(
        TargetAdminUser("a", "pw", "kcr", quota = 3, baseUrl = "kcr.test"),
        TargetAdminUser("b", "pw", "kcr", quota = 2, baseUrl = "kcr.test"),
    )

    private fun job(client: DynamoDbClient) = AssignCarsJob(
        object : UserRepository {
            override suspend fun findSourceAdminUser() = SourceAdminUser("s", "pw")

            override suspend fun findAllTargetAdminUsers() = users
        },
        DynamoDbCarRepository(DynamoDbProperties("cars"), client),
        object : ExcludedAgencyRepository {
            override suspend fun findExcludedAgencies() = ExcludedAgencies(listOf("excluded"))
        },
        RatioAssignStrategy(AssignPolicy(mapOf(DOMESTIC_UNDER_1300 to 1.0), listOf(DOMESTIC_UNDER_1300))),
    )

    @Test
    fun executeAcrossPagesPreservesQuotaExclusionsAndRerunAssignments() = runTest {
        val template = Car("template", "현대 차", "현대", "1", "agency", "s", "p", 1000)
        val uploading = template.copy(
            carNumber = "uploading",
            agency = "excluded",
            assignedUserId = "a",
            uploadStatus = UploadStatus.UPLOADING,
        )
        val pending = uploading.copy(carNumber = "pending", uploadStatus = UploadStatus.PENDING)
        val uploaded = uploading.copy(carNumber = "uploaded", uploadStatus = UploadStatus.UPLOADED)
        val paid = uploaded.copy(carNumber = "paid", paid = true)
        val pool = (1..6).map { template.copy(carNumber = "free$it", price = 1000 + it) }
        val excluded = template.copy(carNumber = "excluded-free", agency = "excluded", price = 1)
        val state = (listOf(uploading, pending, uploaded, paid, excluded) + pool).associateBy { it.carNumber }.toMutableMap()
        val client = mock(DynamoDbClient::class.java, CALLS_REAL_METHODS)
        var pages = 0
        doAnswer {
            val request = it.getArgument<ScanRequest>(0)
            pages++
            val snapshot = state.values.map(::carToItem)
            if (request.exclusiveStartKey().isEmpty()) {
                ScanResponse
                    .builder()
                    .items(
                        snapshot.take(5),
                    ).lastEvaluatedKey(snapshot[4].filterKeys { key -> key == "carNumber" })
                    .build()
            } else {
                ScanResponse.builder().items(snapshot.drop(5)).build()
            }
        }.`when`(client).scan(any(ScanRequest::class.java))
        val saved = mutableListOf<Car>()
        doAnswer {
            val request = it.getArgument<BatchWriteItemRequest>(0)
            val cars = request.requestItems().getValue("cars").map { write -> itemToCar(write.putRequest().item()) }
            saved += cars
            cars.forEach { car -> state[car.carNumber] = car }
            BatchWriteItemResponse.builder().build()
        }.`when`(client).batchWriteItem(any(BatchWriteItemRequest::class.java))

        val result = job(client).execute()

        assertEquals(4, result.assigned)
        assertEquals(2, result.released)
        assertEquals(0, result.shortfall)
        assertEquals(2, pages)
        assertEquals(saved.size, saved.map { it.carNumber }.toSet().size)
        assertEquals(
            setOf("free1", "free2", "free3", "free4"),
            saved
                .filter {
                    it.uploadStatus == UploadStatus.PENDING
                }.map { it.carNumber }
                .toSet(),
        )
        users.forEach { user ->
            assertEquals(
                user.quota,
                state.values.count {
                    it.assignedUserId == user.id &&
                        !it.paid &&
                        it.uploadStatus != UploadStatus.NEEDS_REMOVAL
                },
            )
        }
        assertEquals(uploading, state["uploading"])
        assertEquals(paid, state["paid"])
        assertEquals(excluded, state["excluded-free"])
        assertEquals(null, state.getValue("pending").assignedUserId)
        assertEquals(UploadStatus.NEEDS_REMOVAL, state.getValue("uploaded").uploadStatus)
        val afterFirst = state.toMap()
        saved.clear()

        val rerun = job(client).execute()

        assertEquals(0, rerun.assigned)
        assertEquals(0, rerun.released)
        assertEquals(0, rerun.shortfall)
        assertEquals(emptyList<Car>(), saved)
        assertEquals(afterFirst, state)
        assertEquals(4, pages)
    }

    @Test
    fun executeDoesNotWriteAssignmentsWhenALaterScanPageFails() = runTest {
        val client = mock(DynamoDbClient::class.java, CALLS_REAL_METHODS)
        val first = carToItem(Car("first", "현대 차", "현대", "1", "a", "s", "p", 1000))
        var pages = 0
        var writes = 0
        doAnswer {
            pages++
            if (pages > 1) throw SdkClientException.create("simulated scan failure")
            ScanResponse
                .builder()
                .items(first)
                .lastEvaluatedKey(first.filterKeys { key -> key == "carNumber" })
                .build()
        }.`when`(client).scan(any(ScanRequest::class.java))
        doAnswer {
            writes++
            BatchWriteItemResponse.builder().build()
        }.`when`(client).batchWriteItem(any(BatchWriteItemRequest::class.java))

        assertFailsWith<SdkClientException> { job(client).execute() }

        assertEquals(2, pages)
        assertEquals(0, writes)
    }
}
