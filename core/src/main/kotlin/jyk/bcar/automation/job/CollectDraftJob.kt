package jyk.bcar.automation.job

import jyk.bcar.automation.job.result.CollectDraftResult
import jyk.bcar.port.DraftCarSource
import jyk.bcar.repository.DraftCarRepository
import jyk.bcar.repository.PipelineControlRepository
import org.slf4j.LoggerFactory

class CollectDraftJob(
    private val source: DraftCarSource,
    private val carRepository: DraftCarRepository,
    private val pipelineControl: PipelineControlRepository,
) : AutomationJob<CollectDraftResult> {
    private val logger = LoggerFactory.getLogger(this::class.java)
    override val name: String = "collect-draft"

    override suspend fun execute(): CollectDraftResult {
        logger.info("Collecting draft ids.")
        val collected = source.collect()
        check(collected.isNotEmpty()) { "Empty draft snapshot. Refusing to deactivate all vehicles." }
        val byNumber = collected.associateBy { it.carNumber }
        val changes = carRepository.reconcileDrafts(byNumber)
        pipelineControl.resetDetailChains()
        logger.info("Drafts reconciled: collected=${collected.size}, unique=${byNumber.size}, changed=$changes")
        return CollectDraftResult(message = "drafts collected")
    }
}
