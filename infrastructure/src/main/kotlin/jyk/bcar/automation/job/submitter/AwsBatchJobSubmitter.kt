package jyk.bcar.automation.job.submitter

import jyk.bcar.automation.job.decider.NextJobRequest
import jyk.bcar.configuration.BatchProperties
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.slf4j.LoggerFactory
import org.springframework.stereotype.Component
import software.amazon.awssdk.core.client.config.ClientOverrideConfiguration
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.batch.BatchClient
import software.amazon.awssdk.services.batch.model.JobStatus
import software.amazon.awssdk.services.batch.model.ResourceRequirement
import software.amazon.awssdk.services.batch.model.ResourceType
import java.time.Duration

@Component
class AwsBatchJobSubmitter(
    private val properties: BatchProperties,
    private val client: BatchClient = defaultClient(),
) : BatchJobSubmitter {
    companion object {
        private val ACTIVE_STATUSES = setOf(
            JobStatus.SUBMITTED,
            JobStatus.PENDING,
            JobStatus.RUNNABLE,
            JobStatus.STARTING,
            JobStatus.RUNNING,
        )

        fun defaultClient(): BatchClient =
            BatchClient
                .builder()
                .region(Region.AP_NORTHEAST_2)
                .overrideConfiguration(
                    ClientOverrideConfiguration
                        .builder()
                        .apiCallTimeout(Duration.ofMinutes(1))
                        .apiCallAttemptTimeout(Duration.ofSeconds(20))
                        .build(),
                ).build()
    }

    private val logger = LoggerFactory.getLogger(this::class.java)

    override suspend fun submit(request: NextJobRequest): SubmittedJob = withContext(Dispatchers.IO) {
        val target = properties.jobs[request.jobName]
        if (target == null) {
            logger.error("No Batch target configured for job '{}', skipping. parameters={}", request.jobName, request.parameters)
            return@withContext SubmittedJob(jobName = request.jobName)
        }

        request.skipIfActive?.let { prefix ->
            val active = activeJobNames(target.queue, prefix)
            if (active.isNotEmpty()) {
                logger.warn("Skip submitting '{}': already active {}", request.jobName, active)
                return@withContext SubmittedJob(jobName = request.jobName)
            }
        }

        val command = listOf("--job=${request.jobName}", "--next=true") + request.parameters.map { (k, v) -> "--$k=$v" }
        val name = request.batchJobName()

        val response = client.submitJob {
            it
                .jobName(name)
                .jobQueue(target.queue)
                .jobDefinition(target.definition)
                .containerOverrides { c ->
                    c.command(command)
                    target.memoryMb?.let { mb ->
                        c.resourceRequirements(
                            ResourceRequirement
                                .builder()
                                .type(ResourceType.MEMORY)
                                .value(mb.toString())
                                .build(),
                        )
                    }
                }
        }
        logger.info("Submitted job '{}' id={} command={}", name, response.jobId(), command)
        SubmittedJob(jobName = request.jobName, jobId = response.jobId())
    }

    // JOB_NAME 결과는 계정별로 흩어져 있어 최신 실행도 뒤 페이지에 올 수 있다.
    // 활성 상태별로 모든 페이지를 확인하고 접두사는 여기서 비교한다.
    private fun activeJobNames(queue: String, prefix: String): List<String> {
        for (status in ACTIVE_STATUSES) {
            var token: String? = null
            do {
                val page = client.listJobs {
                    it
                        .jobQueue(queue)
                        .jobStatus(status)
                        .maxResults(100)
                        .nextToken(token)
                }
                val matching = page.jobSummaryList().filter { it.status() in ACTIVE_STATUSES && it.jobName().startsWith(prefix) }
                if (matching.isNotEmpty()) return matching.map { it.jobName() }
                token = page.nextToken()
            } while (!token.isNullOrEmpty())
        }
        return emptyList()
    }
}
