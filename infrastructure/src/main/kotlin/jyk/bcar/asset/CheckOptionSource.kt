package jyk.bcar.asset

import jyk.bcar.configuration.DynamoDbProperties
import jyk.bcar.domain.hasLeasePrice
import jyk.bcar.port.DetailSourceUnavailable
import jyk.bcar.repository.DynamoDbCarRepository
import jyk.bcar.automation.job.act.sources.detail.DetailExtractor
import kotlinx.coroutines.*
import java.nio.file.Files
import java.nio.file.Path
import java.security.MessageDigest
import java.time.Instant
import java.time.Duration

// Do not persist results in inventory. Normal shared source request pacing still applies.
fun main() = runBlocking {
    val db = DynamoDbCarRepository(DynamoDbProperties("bcar-prod-cars"))
    check(!db.isDetailCollectionStopped())
    val controls = DynamoDbCarRepository.defaultClient()
    val cutoff = Instant.now().minus(Duration.ofDays(7))
    val candidates = (0..6).map { shard ->
        async(Dispatchers.IO) {
            db.findAll(shard,7).filter { car ->
                val d = car.detail ?: return@filter false
                car.isActive && d.options.isEmpty() && !d.sourceOptionsEmpty &&
                    d.presentationNumber.isNotBlank() && d.disclosureCheckedAt?.isAfter(cutoff)==true
            }
        }
    }.awaitAll()
    val total = candidates.sumOf { it.size }
    println("AUDIT_TARGET $total")
    require(total <= 1600)
    val results = (0..6).map { shard ->
        async(Dispatchers.IO) {
            val site = requireNotNull(CarmodooDetailCarSource.siteForShard(shard,7))
            val gate = DynamoDbAssetRequestGate(controls,"bcar-prod-asset-references",detailSource=site)
            val source = CarmodooAssetSource(site,gate)
            val extractor = DetailExtractor()
            val confirmed=mutableListOf<String>()
            var errors=0
            var consecutive=0
            var checked=0
            var unexpected=0
            var mismatched=0
            for ((index,car) in candidates[shard].withIndex()) {
                if(index%5==0 && db.isDetailCollectionStopped()) break
                val old=requireNotNull(car.detail)
                val observed=try {
                    withTimeout(45000L) { source.collectDetail(car,extractor) }
                } catch(e: TimeoutCancellationException) {
                    errors++
                    if (++consecutive >= 3) break
                    continue
                } catch(e: CancellationException) {
                    throw e
                } catch(e: DetailSourceUnavailable) {
                    errors++
                    if(generateSequence<Throwable>(e){it.cause}.filterIsInstance<AssetSourceHttpException>()
                          .any{ it.status==403 || it.status==429 } || ++consecutive>=3) break
                    delay(3000)
                    continue
                } catch(_:Exception) {
                    unexpected++
                    continue
                }
                consecutive=0
                when {
                    observed == null -> unexpected++
                    observed.presentationNumber!=old.presentationNumber || car.hasLeasePrice(observed) ||
                      observed.hasMortgage!=old.hasMortgage || observed.hasSeizure!=old.hasSeizure -> mismatched++
                    observed.options.isNotEmpty() -> checked++
                    observed.sourceOptionsEmpty -> {
                        val key=listOf(car.detailPageNum,car.carNumber,old.presentationNumber,old.disclosureCheckedAt.toString()).joinToString("\u0000")
                        confirmed+=java.util.HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(key.toByteArray()))
                    }
                    else -> unexpected++
                }
                if(index%5==4) delay(1000)
            }
            println("AUDIT_SHARD $shard rows=${candidates[shard].size} confirmed=${confirmed.size} selected=$checked unmatched=$mismatched unreadable=$unexpected unavailable=$errors")
            confirmed
        }
    }.awaitAll().flatten()
    Files.write(Path.of(System.getenv("AUDIT_EVIDENCE")),results)
    println("AUDIT_PROVEN ${results.size}")
}
