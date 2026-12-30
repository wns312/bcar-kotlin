package jyk.bcar.configuration

import jyk.bcar.asset.CarmodooDetailCarSource
import jyk.bcar.automation.job.AssignCarsJob
import jyk.bcar.automation.job.CollectCategoryJob
import jyk.bcar.automation.job.CollectDetailJob
import jyk.bcar.automation.job.CollectDraftJob
import jyk.bcar.automation.job.DetailCollectionOptions
import jyk.bcar.automation.job.SyncUploadJob
import jyk.bcar.automation.job.SyncUploadOptions
import jyk.bcar.automation.job.assign.AssignStrategy
import jyk.bcar.automation.job.assign.RatioAssignStrategy
import jyk.bcar.automation.job.boolOption
import jyk.bcar.automation.job.decider.DefaultJobChainDecider
import jyk.bcar.automation.job.intOption
import jyk.bcar.automation.job.option
import jyk.bcar.policy.AssignPolicy
import jyk.bcar.policy.DetailCollectionPolicy
import jyk.bcar.port.CategoryTreeSource
import jyk.bcar.port.DraftCarSource
import jyk.bcar.port.TargetCarSite
import jyk.bcar.repository.CarRepository
import jyk.bcar.repository.CategoryTreeRepository
import jyk.bcar.repository.DraftCarRepository
import jyk.bcar.repository.ExcludedAgencyRepository
import jyk.bcar.repository.PipelineControlRepository
import jyk.bcar.repository.UserRepository
import jyk.bcar.source.HttpDetailCarSource
import org.springframework.beans.factory.annotation.Value
import org.springframework.boot.ApplicationArguments
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration

@Configuration
class JobConfiguration {
    @Bean
    fun assignStrategy(properties: AssignProperties): AssignStrategy =
        RatioAssignStrategy(AssignPolicy(properties.ratio, properties.fallbackOrder))

    @Bean
    fun jobChainDecider(properties: BatchProperties) = DefaultJobChainDecider(properties.detailShards)

    @Bean
    fun collectDraftJob(source: DraftCarSource, cars: DraftCarRepository, control: PipelineControlRepository) =
        CollectDraftJob(source, cars, control)

    @Bean
    fun collectCategoryJob(source: CategoryTreeSource, users: UserRepository, categories: CategoryTreeRepository) =
        CollectCategoryJob(source, users, categories)

    @Bean
    fun assignCarsJob(users: UserRepository, cars: CarRepository, excluded: ExcludedAgencyRepository, strategy: AssignStrategy) =
        AssignCarsJob(users, cars, excluded, strategy = strategy)

    @Bean
    fun previewAssignCarsJob(users: UserRepository, cars: CarRepository, excluded: ExcludedAgencyRepository, strategy: AssignStrategy) =
        AssignCarsJob(users, cars, excluded, previewOnly = true, strategy = strategy)

    @Bean
    fun collectDetailJob(
        cars: CarRepository,
        control: PipelineControlRepository,
        args: ApplicationArguments,
        properties: BatchProperties,
        source: HttpDetailCarSource,
    ): CollectDetailJob {
        val options = if (args.option("job") == "collect-detail") {
            val only = args.boolOption("disclosures-only", default = false)
            val shards = args.intOption("shards") ?: 1
            val gated = !properties.detailSourceGateTable.isNullOrBlank() && CarmodooDetailCarSource.supportsGatedRefresh(shards)
            val chained = args.boolOption("next", default = true)
            val overrideLimit = args.intOption("new-limit")
            val newLimit = overrideLimit ?: properties.detailNewLimit
            require(overrideLimit == null || (!only && !chained && overrideLimit in 1..(properties.detailNewLimit ?: 500))) {
                "A manual new limit requires --next=false and must be within the configured limit."
            }
            require(newLimit == null || newLimit > 0)
            require(shards != 2 || properties.detailShards != 2 || gated) { "Shared inventory requires a source gate" }
            val limit = args.intOption("disclosure-limit") ?: if (gated) 150 else 0
            require(limit in 0..500 && (limit == 0 || gated)) { "Use gated detail shards and a disclosure limit of 0..500" }
            require(!only || (limit > 0 && !chained)) {
                "A disclosures-only run requires --next=false and a positive disclosure limit."
            }
            DetailCollectionOptions(
                shards = shards,
                shard = args.intOption("shard") ?: System.getenv("AWS_BATCH_JOB_ARRAY_INDEX")?.toInt() ?: 0,
                hop = args.intOption("hop") ?: 0,
                idle = args.intOption("idle") ?: 0,
                disclosureLimit = limit,
                disclosuresOnly = only,
                newLimit = newLimit,
                chained = chained,
            )
        } else {
            DetailCollectionOptions()
        }
        return CollectDetailJob(
            cars,
            control,
            options,
            DetailCollectionPolicy(properties.detailMaxHops, properties.detailMaxIdleHops),
            CarmodooDetailCarSource.forShard(options.shard, options.shards, properties.detailSourceGateTable, source),
            ownDealer = properties.ownDealer,
        )
    }

    @Bean
    fun syncUploadJob(
        site: TargetCarSite,
        users: UserRepository,
        cars: CarRepository,
        categories: CategoryTreeRepository,
        properties: UploadProperties,
        args: ApplicationArguments,
        @Value("\${upload.image-shadow.archive-preview:false}") archivePreview: Boolean = false,
        @Value("\${upload.image-shadow.enabled:false}") imageArchiveEnabled: Boolean = false,
    ): SyncUploadJob {
        val archivePilot = args.boolOption("archive-pilot", default = false)
        require(!archivePilot || archivePreview) { "An R2 registration pilot requires the archive preview job profile." }
        val options = if (archivePreview) {
            require(imageArchiveEnabled && args.option("job") == "sync-upload" && !args.boolOption("next", default = true)) {
                "An R2 form preview requires enabled image archiving and --job=sync-upload --next=false."
            }
            val user = requireNotNull(args.option("user")?.takeIf(String::isNotBlank)) { "An R2 form preview requires --user." }
            val carNumber = requireNotNull(args.option("car-number")?.takeIf(String::isNotBlank)) {
                "An R2 form preview requires --car-number."
            }
            val listingId = if (archivePilot) {
                requireNotNull(args.option("listing-id")?.takeIf(String::isNotBlank)) {
                    "An R2 registration pilot requires the expected source --listing-id."
                }
            } else {
                null
            }
            SyncUploadOptions(userId = user, limit = 1, archivePreviewCarNumber = carNumber, archivePilotListingId = listingId)
        } else if (args.option("job") == "sync-upload") {
            SyncUploadOptions(
                userId = args.option("user"),
                delete = args.boolOption("delete", default = true),
                submit = args.boolOption("submit", default = true),
                limit = args.intOption("limit") ?: Int.MAX_VALUE,
            )
        } else {
            SyncUploadOptions(userId = null)
        }
        return SyncUploadJob(site, users, cars, categories, properties.toPolicy(), options)
    }
}
