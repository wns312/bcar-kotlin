# assign-cars scan investigation — 2026-12-21

## Confirmed evidence

- Read-only logs also reconfirmed job `2f902fd0-bc78-458d-988d-bb273796a8e3`: FAILED, three attempts, stopped at 02:25:30 KST. All attempts show Crc32MismatchException with `DynamoDbCarRepository.kt:391` at 02:20:39, 02:22:50 and 02:25:06 KST. Its returned error summary contains no OOM marker.

- BCAR read-only status/log tools reconfirmed job `a21e1177-8d0e-49ab-b31e-2314348c2cd7`: FAILED, three attempts, stopped at 06:22:09 KST. Attempts contain CRC failures at 06:16:18, 06:18:26 and 06:21:46 KST. The last attempt also contains OutOfMemoryError at 06:21:27 and 06:21:42, followed by SdkClientException at 06:21:46. These are separate observations; the evidence does not establish that heap exhaustion caused every CRC failure.
- The inspected source/base is `cb796e631f59c5c19c95f66d54d56bd66137b238`. [Production build 50642649681](https://github.com/wns312/bcar-kotlin/actions/runs/50642649681), job 156266080560, successfully pushed this SHA tag and `latest` at 00:20 KST on December 21. Both push log entries report manifest-list digest `sha256:89eea566d6ff123236e694c2c445234a63203796528c0502f9155f0431cda99d`; the build log reports platform manifest `sha256:26a2e833f633b9a04eda17cbb4f769560900abb21cfbaadcfa6a51db9873898f`.
- This is a published image candidate, **not confirmation of the failed containers' image**. Terraform configures mutable `:latest`, 2048 MiB and one vCPU; those are repository settings, not an observed runtime specification. The available BCAR summaries do not expose job-definition revisions, task image digests, or heap settings. The interrupted direct AWS lookup produced no usable result.
- Compiling the unmodified base with the project's Kotlin 2.1.10 compiler and inspecting `DynamoDbCarRepository$findAll$2` with `javap -v` reproduces generated line 391. Its KotlinDebug SMAP entry is `87#1:391,2`: source line 87, the eager `filterNot` loop. A stack frame beyond the source file's physical length therefore does **not** prove an older deployment. It is consistent with this source.
- Open PRs checked before this change were #104, #68, #67 and #56. None changes this scan path. The existing paged draft reconciliation in commit `2315fa6` addresses `reconcileDrafts`; assignment still calls `findAll`.

## Locally established problem and minimal change

`AssignCarsJob.execute()` calls `findAll`, then plans and finally calls `saveAll`. In `findAll`, Kotlin Iterable `filterNot` exhausts the SDK paginator into a list of raw DynamoDB item maps before `map(::itemToCar)` creates another list. Consequently the complete raw representation is retained during conversion, along with the growing domain representation. The job and strategy also retain the full domain inventory; this patch does not make the whole job constant-memory.

Converting the paginator items to a Sequence and materializing only after mapping removes the inventory-sized intermediate raw-item list. It preserves scan requests, segment selection, control-record filtering, inactive/assigned records, order and the returned List contract. No SDK retry, checksum, heap, assignment, write, workflow or Terraform setting changes.

The change reduces a demonstrated source of heap pressure. It is not a verified fix for the production CRC exception or proof that the production OOM is fully resolved.

## Regression checks

- `DynamoDbCarRepositoryTest.mapsEachPageBeforeFetchingTheNextAndKeepsAllCarsInOrder` uses the SDK's real paginator with a stubbed `DynamoDbClient.scan`. It verifies conversion before the next page, continuation keys, control-record filtering, order and segmented requests. It fails on the unmodified base and passes with the patch.
- `AssignCarsScanTest` executes the actual `AssignCarsJob.execute → DynamoDbCarRepository.findAll → RatioAssignStrategy → saveAll` path with stubbed SDK responses. It checks page-boundary supply, distinct saved keys, cheapest eligible supply, both users' quotas, excluded-agency release/removal, protected UPLOADING/paid cars, and stable assignments on a second execution.
- Its failing-second-page case verifies the exception escapes and no BatchWriteItem request is made. This establishes behavior of the inspected code. It does not independently verify production partial writes or downstream site state.
- Existing assignment strategy, exclusion and item round-trip tests remain relevant. `./gradlew :core:check :infrastructure:check` passed: 93 core cases, 82 infrastructure cases, zero failures; four existing DynamoDbDraftLocalTest cases skipped because BCAR_DYNAMODB_LOCAL_PORT was unset (171 executed). Ktlint passed. Validation used a workspace-local Java 21 JDK/Gradle cache, the inherited proxy and the system Java trust store. The regression was also run against the unmodified base and failed at the intended conversion-before-next-page assertion.

The repository-standard `./gradlew build` also passed for all four modules: 213 cases total, 209 executed successfully, four environment-gated DynamoDB Local cases skipped, zero failures/errors. No production credentials or network responses were used by the new tests; AWS calls were stubbed at the SDK client boundary. The complete application packaging and lint checks passed.

## Remaining operational checks

1. Read Batch DescribeJobs/DescribeJobDefinitions and the corresponding ECS task metadata to identify each failed attempt's job-definition revision, image URI/digest, resource overrides and JVM settings. Resolve the observed digest against ECR SHA tags. Current `latest` alone is insufficient.
2. Compare the actual deployed artifact's stack frame/SMAP and full exception cause chain with this source. CRC response/retry evidence and heap evidence must remain separate until correlated.
3. Inspect read-only attempt logs for scan completion, saving and chain submission markers to determine whether any attempt reached writes. Check assignment/site effects only with existing approved read access; absence of metrics in the summary is not proof of zero writes.
4. After review, separately authorize any deployment or production rerun. Compare heap/GC and scan completion with a representative non-production fixture before considering a production retry.

No production rerun, deployment, merge, configuration change, checksum bypass, heap increase or AWS write was performed. Feature-branch push runs `Dev Build` (tests and local Docker build only); PR opening cannot trigger production image push. The production push workflow runs on main push, and operational workflows are manual. This change does not touch the Terraform PR path filters. Because the repository nevertheless automatically updates the production mutable tag on main push, the user's conditional restriction on PR creation is applied conservatively: prepare a reviewable feature branch only; do not create a PR without clarification of that condition.
