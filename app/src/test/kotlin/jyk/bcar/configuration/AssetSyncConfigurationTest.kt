package jyk.bcar.configuration

import jyk.bcar.automation.job.AutomationJob
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.boot.ApplicationArguments
import org.springframework.boot.DefaultApplicationArguments
import org.springframework.boot.context.properties.bind.Binder
import org.springframework.boot.context.properties.source.MapConfigurationPropertySource
import org.springframework.boot.test.context.runner.ApplicationContextRunner
import java.net.URI
import kotlin.test.assertEquals

class AssetSyncConfigurationTest {
    @Test
    fun registersTheProductionJobOnlyForTheDedicatedBatchProfile() {
        val runner = assetJobRunner("--car-number=12가1234")

        runner.withInitializer { it.environment.setActiveProfiles("prod") }.run {
            assertThat(it).doesNotHaveBean(AutomationJob::class.java)
        }
        val assetBatch = runner.withInitializer { it.environment.setActiveProfiles("prod", "asset-sync-prod") }
        assetBatch.run { assertThat(it).hasSingleBean(AutomationJob::class.java) }
        assetBatch.withPropertyValues("job=collect-draft").run {
            assertThat(it).doesNotHaveBean(AutomationJob::class.java)
        }
    }

    @Test
    fun registersAnInspectionReportShardForProductionBatch() {
        assetJobRunner(
            "--asset-inspection-report=true",
            "--asset-backfill=report-active",
            "--asset-backfill-shard=1",
        ).withInitializer { it.environment.setActiveProfiles("prod", "asset-sync-prod") }
            .run { assertThat(it).hasSingleBean(AutomationJob::class.java) }
    }

    @Test
    fun registersQueueSeederAndInspectionWorkerAsSeparateOperations() {
        for (args in listOf(
            arrayOf("--asset-queue-seed=active-pass"),
            arrayOf("--asset-queue-worker=active-pass", "--asset-inspection-report=true"),
        )) {
            assetJobRunner(*args)
                .withInitializer { it.environment.setActiveProfiles("prod", "asset-sync-prod") }
                .run { assertThat(it).hasSingleBean(AutomationJob::class.java) }
        }
    }

    @Test
    fun refusesToBackfillInactiveVehicles() {
        assetJobRunner("--asset-backfill=photo-inactive", "--asset-backfill-include-inactive=true")
            .withInitializer { it.environment.setActiveProfiles("prod", "asset-sync-prod") }
            .run {
                assertThat(it).hasFailed()
                assertThat(it.startupFailure).hasRootCauseMessage("Asset collection requires active vehicles")
            }
    }

    @Test
    fun registersAnExplicitRepairForOneProductionVehicle() {
        for (reports in listOf(false, true)) {
            assetJobRunner("--car-number=12가1234", "--asset-repair=true", "--asset-dry-run=true", "--asset-inspection-report=$reports")
                .withInitializer { it.environment.setActiveProfiles("prod", "asset-sync-prod") }
                .run { assertThat(it).hasSingleBean(AutomationJob::class.java) }
        }
        assetJobRunner("--asset-backfill=all", "--asset-repair=true")
            .withInitializer { it.environment.setActiveProfiles("prod", "asset-sync-prod") }
            .run {
                assertThat(it).hasFailed()
                assertThat(it.startupFailure).hasRootCauseMessage(
                    "--asset-repair requires the production asset sync profile and one --car-number",
                )
            }
    }

    @Test
    fun rejectsNewGyeonggicarQueueRuns() {
        assetJobRunner("--asset-queue-seed=pilot", "--asset-queue-source=gyeonggicar", "--asset-source-page=1", "--asset-source-limit=3")
            .withInitializer { it.environment.setActiveProfiles("prod", "asset-sync-prod") }
            .run {
                assertThat(it).hasFailed()
                assertThat(it.startupFailure).hasRootCauseMessage("Choose an enabled Carmodoo source")
            }
    }

    private fun assetJobRunner(vararg args: String) = ApplicationContextRunner()
        .withUserConfiguration(AssetSyncConfiguration::class.java)
        .withBean(ApplicationArguments::class.java, { DefaultApplicationArguments(*args) })
        .withBean(DynamoDbProperties::class.java, { DynamoDbProperties("bcar-prod-cars") })
        .withPropertyValues(
            "job=asset-sync",
            "bcar.asset.reference-table=bcar-prod-asset-references",
            "bcar.asset.r2.endpoint=https://account.r2.cloudflarestorage.com",
            "bcar.asset.r2.bucket=bcar-image-storage",
            "bcar.asset.r2.access-key-id=test-id",
            "bcar.asset.r2.secret-access-key=test-key",
        )

    @Test
    fun bindsExplicitApprovalsAndTheCommonBucket() {
        val url = "https://example.com/photos/1.png"
        val properties = Binder(
            MapConfigurationPropertySource(
                mapOf(
                    "bcar.asset.reference-table" to "bcar-dev-asset-references",
                    "bcar.asset.r2.endpoint" to "https://account.r2.cloudflarestorage.com",
                    "bcar.asset.r2.bucket" to "bcar-image-storage",
                    "bcar.asset.r2.access-key-id" to "test-id",
                    "bcar.asset.r2.secret-access-key" to "test-key",
                    "bcar.asset.images[0].listing-id" to "source:123",
                    "bcar.asset.images[0].source-url" to "/photos/1.png",
                    "bcar.asset.images[0].order" to "0",
                    "bcar.asset.images[0].base-uri" to "https://example.com/listings/123",
                    "bcar.asset.images[0].allowed-urls[0]" to url,
                ),
            ),
        ).bind("bcar.asset", AssetSyncSettings::class.java).get()

        assertEquals("bcar-image-storage", properties.r2.bucket)
        assertEquals("bcar-dev-asset-references", properties.referenceTable)
        assertEquals(
            "source:123",
            properties.images
                .single()
                .request.source.listingId,
        )
        assertEquals(setOf(URI(url)), properties.images.single().allowedUrls)
    }
}
