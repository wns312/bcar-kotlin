package jyk.bcar.configuration

import jyk.bcar.automation.job.boolOption
import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail
import jyk.bcar.port.TargetCarSite
import jyk.bcar.repository.CarRepository
import jyk.bcar.repository.CategoryTreeRepository
import jyk.bcar.repository.PipelineControlRepository
import jyk.bcar.repository.UserRepository
import jyk.bcar.source.HttpDetailCarSource
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.mockito.Mockito.mock
import org.springframework.boot.DefaultApplicationArguments
import org.springframework.boot.context.properties.bind.Binder
import org.springframework.boot.env.YamlPropertySourceLoader
import org.springframework.core.env.StandardEnvironment
import org.springframework.core.io.ClassPathResource
import kotlin.test.assertFailsWith

class JobConfigurationTest {
    private val configuration = JobConfiguration()

    @Test
    fun onlyAssignmentHasAProductionMemoryOverride() {
        val environment = StandardEnvironment()
        val yaml = YamlPropertySourceLoader().load("production", ClassPathResource("application-prod.yaml"))
        yaml.forEach { environment.propertySources.addFirst(it) }
        val properties = Binder
            .get(environment)
            .bind("batch", BatchProperties::class.java)
            .get()
        assertEquals(2, properties.detailShards)
        assertEquals(200, properties.detailNewLimit)
        val jobs = properties.jobs
        assertEquals(4096, jobs.getValue("assign-cars").memoryMb)
        assertEquals(null, jobs.getValue("collect-detail").memoryMb)
        assertEquals(null, jobs.getValue("sync-upload").memoryMb)
    }

    @Test
    fun uploadOptionsAreParsedOnlyForSelectedJob() {
        val args = arrayOf("--delete=invalid", "--submit=invalid", "--limit=invalid")
        val properties = UploadProperties(ClassPathResource("upload-comment.txt"), emptyList())
        configuration.syncUploadJob(
            mock(TargetCarSite::class.java),
            mock(UserRepository::class.java),
            mock(CarRepository::class.java),
            mock(CategoryTreeRepository::class.java),
            properties,
            DefaultApplicationArguments("--job=assign-cars", *args),
        )

        assertFailsWith<IllegalArgumentException> {
            configuration.syncUploadJob(
                mock(TargetCarSite::class.java),
                mock(UserRepository::class.java),
                mock(CarRepository::class.java),
                mock(CategoryTreeRepository::class.java),
                properties,
                DefaultApplicationArguments("--job=sync-upload", "--user=u", "--delete=invalid"),
            )
        }
    }

    @Test
    fun archivePreviewRequiresASelectedVehicleAndDisablesChaining() {
        fun preview(enabled: Boolean, vararg args: String) = configuration.syncUploadJob(
            mock(TargetCarSite::class.java),
            mock(UserRepository::class.java),
            mock(CarRepository::class.java),
            mock(CategoryTreeRepository::class.java),
            UploadProperties(ClassPathResource("upload-comment.txt"), emptyList()),
            DefaultApplicationArguments("--job=sync-upload", "--user=u", *args),
            archivePreview = true,
            imageArchiveEnabled = enabled,
        )

        assertFailsWith<IllegalArgumentException> { preview(true, "--next=false") }
        assertFailsWith<IllegalArgumentException> { preview(true, "--car-number=12가1234") }
        assertFailsWith<IllegalArgumentException> { preview(false, "--next=false", "--car-number=12가1234") }
        assertFailsWith<IllegalArgumentException> { preview(true, "--next=false", "--car-number=12가1234", "--archive-pilot=true") }
        preview(true, "--next=false", "--car-number=12가1234")
        preview(true, "--next=false", "--car-number=12가1234", "--archive-pilot=true", "--listing-id=12345")
    }

    @Test
    fun detailCliOptionsReachUseCaseAndEmptyShardCompletes() = runTest {
        val scans = mutableListOf<Pair<Int, Int>>()
        var completions = 0
        val cars = object : CarRepository {
            override suspend fun findAll(segment: Int, totalSegments: Int): List<Car> {
                scans += segment to totalSegments
                return emptyList()
            }

            override suspend fun findByAssignedUser(userId: String) = error("Unexpected assigned query")

            override suspend fun refreshDisclosures(car: Car, observed: CarDetail) = error("Unexpected refresh")

            override suspend fun saveAll(cars: List<Car>) = error("Unexpected write")
        }
        val control = object : PipelineControlRepository {
            override suspend fun isDetailCollectionStopped() = false

            override suspend fun markDetailChainDone(): Int = ++completions

            override suspend fun resetDetailChains() = error("Unexpected reset")
        }
        val source = mock(HttpDetailCarSource::class.java)
        val job = configuration.collectDetailJob(
            cars,
            control,
            DefaultApplicationArguments("--job=collect-detail", "--shards=3", "--shard=1", "--hop=4", "--idle=1"),
            BatchProperties(),
            source,
        )

        val result = job.execute()

        assertEquals(listOf(1 to 3), scans)
        assertEquals(1, result.shard)
        assertEquals(3, result.shards)
        assertEquals(4, result.hop)
        assertEquals(2, result.idleHops)
        assertTrue(result.chainEnded)
        assertEquals(1, completions)
    }

    @Test
    fun rejectUnboundedOrChainedManualSamplesAndMissingProductionGate() {
        fun configure(gate: String?, vararg args: String) = configuration.collectDetailJob(
            mock(CarRepository::class.java),
            mock(PipelineControlRepository::class.java),
            DefaultApplicationArguments("--job=collect-detail", "--shards=2", *args),
            BatchProperties(detailShards = 2, detailNewLimit = 200, detailSourceGateTable = gate),
            mock(HttpDetailCarSource::class.java),
        )
        assertFailsWith<IllegalArgumentException> { configure(null) }
        assertFailsWith<IllegalArgumentException> { configure("table", "--new-limit=1") }
        assertFailsWith<IllegalArgumentException> { configure("table", "--next=false", "--new-limit=201") }
        assertFailsWith<IllegalArgumentException> { configure("table", "--next=false", "--new-limit=0") }
        assertFailsWith<IllegalArgumentException> { configure("table", "--next=false", "--new-limit=1", "--disclosures-only=true") }
    }

    @Test
    fun booleanCliDefaultsRemainTrueAndRejectOtherValues() {
        val defaults = DefaultApplicationArguments()
        assertTrue(defaults.boolOption("next", default = true))
        assertTrue(defaults.boolOption("delete", default = true))
        assertTrue(defaults.boolOption("submit", default = true))
        assertFalse(DefaultApplicationArguments("--submit=false").boolOption("submit", default = true))
        assertFailsWith<IllegalArgumentException> {
            DefaultApplicationArguments("--next=yes").boolOption("next", default = true)
        }
    }
}
