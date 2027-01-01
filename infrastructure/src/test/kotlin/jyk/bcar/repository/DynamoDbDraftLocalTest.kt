package jyk.bcar.repository

import jyk.bcar.automation.job.CollectDraftJob
import jyk.bcar.configuration.DynamoDbProperties
import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail
import jyk.bcar.domain.OptionEvidence
import jyk.bcar.domain.UploadStatus
import jyk.bcar.port.DraftCarSource
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BillingMode
import software.amazon.awssdk.services.dynamodb.model.KeyType
import software.amazon.awssdk.services.dynamodb.model.ScalarAttributeType
import software.amazon.awssdk.services.dynamodb.model.ScanRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemResponse
import java.net.URI
import java.time.Instant
import java.util.UUID
import java.util.function.Consumer
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

@EnabledIfEnvironmentVariable(named = "BCAR_DYNAMODB_LOCAL_PORT", matches = "[0-9]{1,5}")
class DynamoDbDraftLocalTest {
    private val detail = CarDetail(
        "category",
        2000,
        "2020",
        100,
        "white",
        "auto",
        "fuel",
        "p",
        "no",
        "r",
        "2026-12-01",
        false,
        false,
        "/report",
        listOf("/photo"),
        "source",
        tradeType = "매매알선",
        sellingDealer = "예시상사",
    )

    @Test
    fun preservesOnlyConfirmedSameListingDuringRepairAndRemainsIdempotent() = withLocalTable { client, table, repository ->
        val old = sampleDraft("12가3456").copy(detailPageNum = "12345678", isActive = false, detail = detail)
        val broken = old.copy(carNumber = String(old.carNumber.toByteArray(), charset("EUC-KR")), isActive = true, detail = null)
        val other = old.copy(carNumber = "13나4567", detailPageNum = "87654321")
        repository.saveAll(listOf(old, broken, other))
        val fresh = old.copy(isActive = true, price = 2200, detail = null)
        val relisted = other.copy(isActive = true, detail = null)
        val snapshot = listOf(fresh, relisted).associateBy { it.carNumber }
        assertEquals(3, DynamoDbDraftReconciler(client, table, repairEncoding = true).reconcile(snapshot))
        assertEquals(0, repository.reconcileDrafts(snapshot))
        val saved = repository.findAll().associateBy { it.carNumber }
        assertEquals(fresh.copy(detail = detail), saved[fresh.carNumber])
        assertEquals(relisted, saved[other.carNumber])
        assertEquals(false, saved.getValue(broken.carNumber).isActive)
        assertEquals(setOf(fresh.carNumber, other.carNumber), repository.findActive().map { it.carNumber }.toSet())
        val shards = (0 until 7).flatMap { repository.findActive(it, 7) }
        assertEquals(repository.findActive().sortedBy { it.carNumber }, shards.sortedBy { it.carNumber })
    }

    @Test
    fun dealerMatchRequiresTheSameDraftAndIsClearedOnConflictingEvidence() = withLocalTable { _, _, repository ->
        val base = detail.copy(registerNumber = "12345678", presentationNumber = "2026-1")
        val car = sampleDraft("12가3456").copy(agency = "예시상사", detailPageNum = base.registerNumber, detail = base)
        val found = base.copy(ownDealer = car.agency, disclosureCheckedAt = Instant.now())
        repository.saveAll(listOf(car))
        assertEquals(false, repository.refreshDisclosures(car.copy(agency = "다른상사"), found))
        assertEquals(true, repository.refreshDisclosures(car, found))
        val matched = car.copy(detail = found)
        assertEquals(matched, repository.findAll().single())
        assertEquals(true, repository.refreshDisclosures(matched, found.copy(ownDealer = null, sellingDealer = "다른상사")))
        assertEquals(found.copy(ownDealer = null), repository.findAll().single().detail)
        repository.saveAll(listOf(matched))
        val moved = car.copy(agency = "다른상사", detail = null)
        repository.reconcileDrafts(mapOf(moved.carNumber to moved))
        assertEquals(moved.copy(detail = found.copy(ownDealer = null)), repository.findAll().single())
        repository.saveAll(listOf(car.copy(detail = null)))
        repository.reconcileDrafts(mapOf(moved.carNumber to moved))
        assertEquals(moved, repository.findAll().single())
    }

    @Test
    fun updatesOnlyCurrentDisclosuresAndRejectsStaleWrites() = withLocalTable { _, _, repository ->
        val saved = sampleDraft("vehicle").copy(detail = detail, assignedUserId = "owner", price = 1234)
        repository.saveAll(listOf(saved))
        val now = Instant.parse("2026-12-19T06:00:00Z")
        val refreshed = detail.copy(
            options = listOf("내비게이션", "후방 카메라"),
            optionEvidence = OptionEvidence("carmodoo:mirror", 2, 4),
            disclosureCheckedAt = now,
            hasSeizure = null,
            hasMortgage = true,
        )
        val observed = refreshed.copy(sourceKey = "carmodoo:mirror", images = emptyList(), carCheckSrc = "", sellingDealer = "미러")
        assertEquals(false, repository.refreshDisclosures(saved.copy(detailPageNum = "changed"), observed))
        assertEquals(true, repository.refreshDisclosures(saved, observed))
        assertEquals(false, repository.refreshDisclosures(saved, observed))
        val current = saved.copy(detail = refreshed)
        assertEquals(current, repository.findAll().single())
        val cleared = refreshed.copy(optionEvidence = null, options = emptyList(), hasSeizure = false, hasMortgage = null)
        assertEquals(true, repository.refreshDisclosures(current, cleared))
        assertEquals(saved.copy(detail = cleared), repository.findAll().single())
        repository.saveAll(listOf(saved.copy(isActive = false)))
        assertEquals(false, repository.refreshDisclosures(saved, observed))
    }

    @Test
    fun storesOnlyDraftChangesAndPreservesOtherAttributes() = withLocalTable { client, table, repository ->
        val saved = sampleDraft("price").copy(
            detail = detail,
            detailError = "previous error",
            assignedUserId = "user",
            assignedAt = Instant.EPOCH,
            targetSite = "site",
            uploadStatus = UploadStatus.UPLOADED,
            uploadedAt = Instant.EPOCH,
            uploadError = "upload error",
            uploadAttempts = 2,
            externalId = "external",
            paid = true,
        )
        val existing = listOf(
            saved,
            saved.copy(carNumber = "same"),
            saved.copy(carNumber = "relisted", isActive = false),
            saved.copy(carNumber = "newListing"),
            saved.copy(carNumber = "inactive", isActive = false),
        ) + UploadStatus.entries.map { saved.copy(carNumber = it.name, uploadStatus = it) }
        val source = listOf(
            sampleDraft("price").copy(price = 123),
            sampleDraft("same").copy(detailPageNum = saved.detailPageNum),
            sampleDraft("relisted").copy(detailPageNum = saved.detailPageNum),
            sampleDraft("newListing"),
            sampleDraft("insert"),
        )
        val extra = mapOf("unknown" to AttributeValue.fromS("preserved"))
        for (car in existing) client.putItem { it.tableName(table).item(carToItem(car) + extra) }
        repository.resetDetailChains()
        val changes = Car.reconcile(existing, source)
        val snapshot = source.associateBy { it.carNumber }
        assertEquals(changes.size, repository.reconcileDrafts(snapshot))
        val expected = (existing + changes).associateBy { it.carNumber }
        assertEquals(expected, repository.findAll().associateBy { it.carNumber })
        val raw = client.scan { it.tableName(table) }.items().associateBy { it.getValue("carNumber").s() }
        for (car in existing) assertEquals(extra["unknown"], raw.getValue(car.carNumber)["unknown"])
        assertEquals("0", raw.getValue("_control").getValue("detailChainsDone").n())
        assertEquals(0, repository.reconcileDrafts(snapshot))
    }

    @Test
    fun interruptedWritesResumeWithoutResettingTheChainEarly() = withLocalTable { client, table, repository ->
        val existing = listOf(sampleDraft("a"), sampleDraft("b"))
        repository.saveAll(existing)
        repository.markDetailChainDone()
        val source = DraftCarSource { existing.map { it.copy(price = 2000) } }
        val failing = object : DynamoDbClient by client {
            var writes = 0

            override fun scan(request: ScanRequest) = client.scan(request)

            override fun updateItem(builder: Consumer<UpdateItemRequest.Builder>): UpdateItemResponse {
                check(++writes < 2) { "Interrupted write" }
                return client.updateItem(builder)
            }
        }
        val job = CollectDraftJob(source, DynamoDbCarRepository(DynamoDbProperties(table), failing), repository)
        assertFailsWith<IllegalStateException> { job.execute() }
        assertEquals(1, repository.findAll().count { it.price == 2000 })
        assertEquals(2, repository.markDetailChainDone())
        CollectDraftJob(source, repository, repository).execute()
        assertEquals(2, repository.findAll().count { it.price == 2000 })
        assertEquals(1, repository.markDetailChainDone())
    }

    @Test
    fun conditionalUpdatesAcrossMultiplePages() = withLocalTable { _, _, repository ->
        val active = List(22234) { sampleDraft(it.toString()) }
        val inactive = (active.size until 56589).map { sampleDraft(it.toString()).copy(isActive = false) }
        repository.saveAll((active + inactive).map { it.copy(detail = detail) })
        for (count in listOf(1212, 2424)) {
            val updated = active.mapIndexed { i, car -> if (i < count) car.copy(price = count) else car }
            val snapshot = updated.associateBy { it.carNumber }
            assertEquals(count, repository.reconcileDrafts(snapshot))
            assertEquals(0, repository.reconcileDrafts(snapshot))
        }
    }

    private fun withLocalTable(test: suspend (DynamoDbClient, String, DynamoDbCarRepository) -> Unit) = runBlocking {
        val port = System.getenv("BCAR_DYNAMODB_LOCAL_PORT").toInt()
        val table = "draft-test-${UUID.randomUUID()}"
        DynamoDbClient
            .builder()
            .endpointOverride(URI.create("http://127.0.0.1:$port"))
            .region(Region.AP_NORTHEAST_2)
            .credentialsProvider(StaticCredentialsProvider.create(AwsBasicCredentials.create("local", "local")))
            .build()
            .use { client ->
                client.createTable { builder ->
                    builder
                        .tableName(table)
                        .billingMode(BillingMode.PAY_PER_REQUEST)
                        .attributeDefinitions({ it.attributeName("carNumber").attributeType(ScalarAttributeType.S) })
                        .keySchema({ it.attributeName("carNumber").keyType(KeyType.HASH) })
                }
                try {
                    test(client, table, DynamoDbCarRepository(DynamoDbProperties(table), client))
                } finally {
                    client.deleteTable { it.tableName(table) }
                }
            }
    }
}
