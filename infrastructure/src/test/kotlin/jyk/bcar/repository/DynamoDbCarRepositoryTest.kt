package jyk.bcar.repository

import jyk.bcar.asset.AssetCollectionKind
import jyk.bcar.asset.AssetVehicle
import jyk.bcar.configuration.DynamoDbProperties
import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail
import jyk.bcar.domain.UploadStatus
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.mockito.ArgumentMatchers.any
import org.mockito.Mockito.CALLS_REAL_METHODS
import org.mockito.Mockito.doAnswer
import org.mockito.Mockito.mock
import org.springframework.boot.context.properties.bind.Binder
import org.springframework.core.env.StandardEnvironment
import org.springframework.core.env.SystemEnvironmentPropertySource
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ScanRequest
import software.amazon.awssdk.services.dynamodb.model.ScanResponse
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsResponse
import java.time.Instant

class DynamoDbCarRepositoryTest {
    @Test
    fun mapsEachPageBeforeFetchingTheNextAndKeepsAllCarsInOrder() = runTest {
        val client = mock(DynamoDbClient::class.java, CALLS_REAL_METHODS)
        val first = Car("first", "t", "현대", "1", "a", "s", "p", 1000)
        val second = first.copy(carNumber = "second", isActive = false)
        var firstMapped = false
        val active = mock(AttributeValue::class.java)
        doAnswer {
            firstMapped = true
            true
        }.`when`(active).bool()
        val cursor = mapOf("carNumber" to AttributeValue.fromS("first"))
        val requests = mutableListOf<ScanRequest>()
        doAnswer {
            val request = it.getArgument<ScanRequest>(0)
            requests += request
            when (requests.size) {
                1 ->
                    ScanResponse
                        .builder()
                        .items(
                            mapOf("carNumber" to AttributeValue.fromS("_control")),
                            carToItem(first) + ("isActive" to active),
                        ).lastEvaluatedKey(cursor)
                        .build()
                2 -> {
                    assertTrue(firstMapped, "The first page must be mapped before fetching another page")
                    assertEquals(cursor, request.exclusiveStartKey())
                    ScanResponse.builder().items(carToItem(second)).build()
                }
                else -> error("Unexpected extra scan")
            }
        }.`when`(client).scan(any(ScanRequest::class.java))

        val cars = DynamoDbCarRepository(DynamoDbProperties("cars"), client).findAll(segment = 1, totalSegments = 2)

        assertEquals(listOf(first, second), cars)
        assertEquals(2, requests.size)
        requests.forEach {
            assertEquals("cars", it.tableName())
            assertEquals(1, it.segment())
            assertEquals(2, it.totalSegments())
        }
    }

    @Test
    fun bindsTheBatchEnvironmentVariablesForAssetQueues() {
        val environment = StandardEnvironment().apply {
            propertySources.replace(
                StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME,
                SystemEnvironmentPropertySource(
                    StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME,
                    mapOf(
                        "DYNAMODB_CARSTABLE" to "cars",
                        "DYNAMODB_ASSETPHOTOQUEUETABLE" to "references",
                        "DYNAMODB_ASSETREPORTQUEUEENABLED" to "true",
                    ),
                ),
            )
        }
        val properties = Binder.get(environment).bind("dynamodb", DynamoDbProperties::class.java).get()
        assertEquals(DynamoDbProperties("cars", "references", assetReportQueueEnabled = true), properties)
    }

    @Test
    fun itemRoundTrip() {
        val withoutDetail = Car(
            carNumber = "11가1111",
            title = "현대 유니버스",
            company = "현대",
            detailPageNum = "12345678",
            agency = "상사",
            seller = "홍길동",
            sellerPhone = "010-1111-2222",
            price = 4200,
            isActive = false,
        )
        val withDetail = withoutDetail.copy(
            isActive = true,
            detail = CarDetail(
                category = "대형",
                displacement = 2970,
                modelYear = "2019-03",
                mileage = 123456,
                color = "검정",
                gearBox = "오토",
                fuelType = "경유",
                presentationNumber = "제시123",
                hasAccident = "무사고",
                registerNumber = "등록-77",
                presentationsDate = "2025-02-01",
                hasSeizure = true,
                hasMortgage = false,
                carCheckSrc = "https://check.example.com/report/123",
                images = listOf("/a.jpg", "/b.jpg"),
            ),
        )

        val assigned = withDetail.copy(
            assignedUserId = "user-1",
            assignedAt = Instant.parse("2026-09-20T01:02:03Z"),
            targetSite = "kcr",
            uploadStatus = UploadStatus.UPLOADED,
            uploadedAt = Instant.parse("2026-09-20T02:00:00Z"),
            uploadError = "boom",
            externalId = "ext-9",
            detailError = "no category",
        )

        assertEquals(withoutDetail, itemToCar(carToItem(withoutDetail)))
        assertEquals(withDetail, itemToCar(carToItem(withDetail)))
        assertEquals(assigned, itemToCar(carToItem(assigned)))
        val advertised = withDetail.copy(detail = withDetail.detail!!.copy(tradeType = "매매알선", sellingDealer = "(주)예시카"))
        assertEquals(advertised, itemToCar(carToItem(advertised)))
        val checked = withDetail.copy(
            detail = withDetail.detail!!.copy(
                hasSeizure = null,
                hasMortgage = true,
                options = listOf("자동 에어컨", "스마트키"),
                disclosureCheckedAt = Instant.parse("2026-12-19T06:00:01Z"),
            ),
        )
        assertEquals(checked, itemToCar(carToItem(checked)))
    }

    @Test
    fun legacyItemWithoutUploadFieldsReadsAsNone() {
        val legacy = carToItem(
            Car("1", "t", "c", "1", "a", "s", "p", 1),
        ).filterKeys { it != "uploadStatus" }

        assertEquals(UploadStatus.NONE, itemToCar(legacy).uploadStatus)
    }

    @Test
    fun savesCollectedDetailsAndEnqueuesPhotosInTheSameConditionalWrite() = runTest {
        val detail = CarDetail(
            "대형",
            2970,
            "2019-03",
            123456,
            "검정",
            "오토",
            "경유",
            "제시123",
            "무사고",
            "등록-77",
            "2025-02-01",
            false,
            false,
            "https://ck.carmodoo.com/carCheck/carmodooPrint.do?example=yes",
            listOf("/first.jpg", "/second.jpg"),
        )
        val car = Car("11가1111", "현대 유니버스", "현대", "12345678", "상사", "판매자", "", 4200, isActive = true, detail = detail)
        val vehicle = AssetVehicle(car.carNumber, car.detailPageNum, detail.images)
        val client = mock(DynamoDbClient::class.java, CALLS_REAL_METHODS)
        val writes = mutableListOf<TransactWriteItemsRequest>()
        doAnswer {
            writes += it.getArgument<TransactWriteItemsRequest>(0)
            TransactWriteItemsResponse.builder().build()
        }.`when`(client).transactWriteItems(any(TransactWriteItemsRequest::class.java))

        DynamoDbCarRepository(DynamoDbProperties("cars", "references"), client).saveCollectedDetails(listOf(car))

        val items = writes.single().transactItems()
        assertEquals(2, items.size)
        val update = items[0].update()
        assertEquals("cars", update.tableName())
        assertEquals(car.detailPageNum, update.expressionAttributeValues().getValue(":listing").s())
        assertEquals("isActive = :active AND detailPageNum = :listing AND attribute_not_exists(#detail)", update.conditionExpression())
        val queued = items[1].put()
        assertEquals("references", queued.tableName())
        assertEquals("asset-photo-queue:thebestcar", queued.item().getValue("listingId").s())
        assertEquals(car.carNumber, queued.item().getValue("referenceId").s())
        assertEquals(vehicle.listingId, queued.item().getValue("sourceListingId").s())
        assertEquals(vehicle.sourceKey, queued.item().getValue("assetSourceKey").s())
        assertEquals(vehicle.photoListHash(), queued.item().getValue("photoListHash").s())

        writes.clear()
        val collectedFromSite = car.copy(detail = detail.copy(sourceKey = "carmodoo:gyeonggicar"))
        DynamoDbCarRepository(DynamoDbProperties("cars", "references", assetReportQueueEnabled = true), client)
            .saveCollectedDetails(listOf(collectedFromSite))
        val collectedItems = writes.single().transactItems()
        assertEquals(3, collectedItems.size)
        val photoRequest = collectedItems[1].put().item()
        val reportRequest = collectedItems[2].put().item()
        assertEquals("asset-photo-queue:thebestcar", photoRequest.getValue("listingId").s())
        assertEquals("asset-report-queue:thebestcar", reportRequest.getValue("listingId").s())
        for (request in listOf(photoRequest, reportRequest)) {
            assertEquals(vehicle.listingId, request.getValue("sourceListingId").s())
            assertEquals("carmodoo:gyeonggicar", request.getValue("assetSourceKey").s())
        }
        assertEquals(vehicle.photoListHash(), photoRequest.getValue("photoListHash").s())
        val reportVehicle = vehicle.copy(inspectionReportUrl = detail.carCheckSrc)
        assertEquals(AssetCollectionKind.INSPECTION_REPORT.fingerprint(reportVehicle), reportRequest.getValue("reportUrlHash").s())
    }
}
