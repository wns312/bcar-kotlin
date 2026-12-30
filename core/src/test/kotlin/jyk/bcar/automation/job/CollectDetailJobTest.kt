package jyk.bcar.automation.job

import jyk.bcar.automation.job.decider.DefaultJobChainDecider
import jyk.bcar.automation.job.result.DetailOutcome
import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail
import jyk.bcar.domain.UploadStatus
import jyk.bcar.policy.DetailCollectionPolicy
import jyk.bcar.port.DetailCarSource
import jyk.bcar.port.DetailFailureOrigin
import jyk.bcar.port.DetailFallbackPaused
import jyk.bcar.port.DetailHttpFailure
import jyk.bcar.port.DetailSourceUnavailable
import jyk.bcar.port.TakeoverListing
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.time.Instant
import kotlin.test.assertFailsWith

class CollectDetailJobTest {
    @Test
    fun newLimitCountsDeferredAttemptsAndDoesNotResubmitTheRestOfTheShard() = runTest {
        val cars = RecordingCars((1..9).map { draftCar(it.toString()) })
        val control = RecordingControl(doneCount = 2)
        val seen = mutableSetOf<String>()
        val source = DetailCarSource {
            assertTrue(seen.add(it.carNumber))
            if (seen.size == 1) throw DetailFallbackPaused(403, DetailSourceUnavailable("paused", Exception()))
            carDetail()
        }
        val options = DetailCollectionOptions(shards = 2, shard = 1, newLimit = 3)
        val result = CollectDetailJob(cars, control, options, DetailCollectionPolicy(), source).execute()
        assertEquals(3, seen.size)
        assertEquals(2, cars.saved.size)
        assertEquals(7, result.remaining)
        assertTrue(result.message.orEmpty().contains("deferred=1 "))
        assertTrue(result.message.orEmpty().contains("postponed=6"))
        assertEquals(DetailOutcome.DEFERRED, result.outcome)
        assertEquals(1, control.completed)
        assertEquals("assign-cars", DefaultJobChainDecider(2).decide(result).single().jobName)
    }

    @Test
    fun standaloneSampleSavesOnlyItsLimitAndDoesNotChangeTheScheduledBarrier() = runTest {
        val cars = RecordingCars((1..5).map { draftCar(it.toString()) })
        val control = RecordingControl()
        val options = DetailCollectionOptions(shards = 2, newLimit = 1, chained = false)
        val result = CollectDetailJob(cars, control, options, DetailCollectionPolicy(), DetailCarSource { carDetail() }).execute()
        assertEquals(1, cars.saved.size)
        assertEquals(4, result.remaining)
        assertEquals(0, control.completed)
        assertTrue(result.chainEnded)
        assertTrue(DefaultJobChainDecider(2).decide(result).isEmpty())
    }

    @Test
    fun attributesOnlyMatchingListingsOnCollectionAndRefreshWithoutRewritingTheMirror() = runTest {
        val stock = draftCar("12가3456").copy(agency = "더베스트 자동차", detailPageNum = "12345678")
        val mirror = carDetail().copy(
            sourceKey = "carmodoo:jym",
            registerNumber = stock.detailPageNum,
            tradeType = "매매알선",
            sellingDealer = "더베스트자동차",
            disclosureCheckedAt = Instant.now(),
        )
        val old = stock.copy(
            carNumber = "34나5678",
            detailPageNum = "98765432",
            detail = mirror.copy(
                registerNumber = "98765432",
                disclosureCheckedAt = null,
            ),
        )
        val other = listOf("agency", "dealer", "registration", "presentation", "trade").map {
            stock.copy(carNumber = it, agency = if (it == "agency") "더베스트자동차2" else stock.agency)
        }
        val cars = RecordingCars(listOf(stock, old) + other)
        val source = DetailCarSource {
            when (it.carNumber) {
                "dealer" -> mirror.copy(sellingDealer = "(주)더베스트자동차")
                "registration" -> mirror.copy(registerNumber = "00000000")
                "presentation" -> mirror.copy(presentationNumber = "미확인")
                "trade" -> mirror.copy(tradeType = null)
                old.carNumber -> mirror.copy(registerNumber = it.detailPageNum, sourceKey = null)
                else -> mirror
            }
        }
        val options = DetailCollectionOptions(disclosureLimit = 1)
        CollectDetailJob(cars, RecordingControl(), options, DetailCollectionPolicy(), source, "더베스트자동차").execute()
        assertEquals(mirror.copy(ownDealer = "더베스트자동차"), cars.saved.first().detail)
        assertEquals(5, cars.saved.count { it.detail?.ownDealer == null })
        assertEquals(
            "더베스트자동차",
            cars.refreshed
                .single()
                .second.ownDealer,
        )
    }

    @Test
    fun pausedFallbackLeavesUnresolvedListingsUntouchedAndContinuesOnAssignedSource() = runTest {
        val cars = RecordingCars(
            listOf(
                draftCar("defer"),
                draftCar("good"),
                draftCar("defer-old").copy(detail = carDetail()),
                draftCar("old").copy(detail = carDetail()),
            ),
        )
        val control = RecordingControl()
        val source = DetailCarSource {
            if (it.carNumber.startsWith("defer")) throw DetailFallbackPaused(403, DetailSourceUnavailable("paused", Exception()))
            carDetail().copy(disclosureCheckedAt = Instant.now())
        }
        val options = DetailCollectionOptions(disclosureLimit = 2)
        val result = CollectDetailJob(cars, control, options, DetailCollectionPolicy(), source).execute()

        assertEquals(listOf("good"), cars.saved.map { it.carNumber })
        assertEquals(listOf("old"), cars.refreshed.map { it.first.carNumber })
        assertEquals(DetailOutcome.DEFERRED, result.outcome)
        assertTrue(result.message.orEmpty().contains("refreshDeferred=1 refreshBlocked=false"))
        assertEquals(1, result.remaining)
        assertTrue(result.chainEnded)
        assertEquals(1, control.completed)
    }

    @Test
    fun fetchBlockPersistsAlreadyParsedCarsAndLeavesRemainingForNextHop() = runTest {
        val cars = RecordingCars(listOf(draftCar("one"), draftCar("blocked"), draftCar("later")))
        val control = RecordingControl()
        val source = FakeSource(fetch = { if (it == "blocked") error("connection reset") else it.toByteArray() })
        val job = CollectDetailJob(cars, control, DetailCollectionOptions(shards = 3, shard = 1, hop = 2), DetailCollectionPolicy(), source)

        val result = job.execute()

        assertEquals(listOf(1 to 3), cars.scans)
        assertEquals(listOf("one", "blocked"), source.fetched)
        assertEquals(listOf("one"), cars.saved.map { it.carNumber })
        assertEquals(carDetail(), cars.saved.single().detail)
        assertEquals(2, result.remaining)
        assertEquals(0, result.idleHops)
        assertFalse(result.chainEnded)
        assertEquals(0, control.completed)
    }

    @Test
    fun malformedAndTakeoverPagesUseDifferentDeactivationRulesAndFinishChain() = runTest {
        val uploaded = draftCar("excluded").copy(assignedUserId = targetUser.id, uploadStatus = UploadStatus.UPLOADED)
        val cars = RecordingCars(listOf(draftCar("malformed"), uploaded, draftCar("good")))
        val control = RecordingControl(doneCount = 3)
        val source = FakeSource(parse = {
            when (it.decodeToString()) {
                "malformed" -> throw IllegalArgumentException("missing detail box")
                "excluded" -> throw TakeoverListing()
                else -> carDetail()
            }
        })

        val result = CollectDetailJob(cars, control, DetailCollectionOptions(shards = 3), DetailCollectionPolicy(), source).execute()

        val malformed = cars.saved.single { it.carNumber == "malformed" }
        assertFalse(malformed.isActive)
        assertEquals("missing detail box", malformed.detailError)
        val excluded = cars.saved.single { it.carNumber == "excluded" }
        assertFalse(excluded.isActive)
        assertEquals(UploadStatus.NEEDS_REMOVAL, excluded.uploadStatus)
        assertEquals(targetUser.id, excluded.assignedUserId)
        assertEquals("리스·렌트 승계 매물", excluded.detailError)
        assertTrue(cars.saved.single { it.carNumber == "good" }.isActive)
        assertEquals(0, result.remaining)
        assertTrue(result.chainEnded)
        assertEquals(3, result.chainsDone)
        assertEquals(1, control.completed)
    }

    @Test
    fun pauseEndsOnlyTheAssignedChainAndPreservesPartialWrites() = runTest {
        for (origin in DetailFailureOrigin.entries) {
            for (status in listOf(403, 429)) {
                val cars = RecordingCars(listOf(draftCar("good"), draftCar("blocked"), draftCar("later")))
                val control = RecordingControl(doneCount = 7)
                val source = DetailCarSource {
                    if (it.carNumber != "good") throw DetailHttpFailure("carmodoo:pocari", status, origin, false, Exception())
                    carDetail()
                }
                val result = CollectDetailJob(cars, control, DetailCollectionOptions(7, 2), DetailCollectionPolicy(), source).execute()
                assertEquals(listOf("good"), cars.saved.map { it.carNumber })
                assertEquals(2, result.remaining)
                assertEquals(DetailOutcome.PAUSED, result.outcome)
                assertTrue(result.chainEnded && result.success)
                assertEquals(1, control.completed)
                assertEquals("assign-cars", DefaultJobChainDecider(7).decide(result).single().jobName)
            }
        }
    }

    @Test
    fun alreadyPausedFirstListingSkipsRefreshAndNextHopButTransientFailureRetries() = runTest {
        for (status in listOf(429, 503)) {
            val cars = RecordingCars(listOf(draftCar("blocked"), draftCar("old").copy(detail = carDetail())))
            val control = RecordingControl()
            var attempts = 0
            val origin = if (status == 429) DetailFailureOrigin.GATE else DetailFailureOrigin.HTTP
            val source = DetailCarSource {
                attempts++
                throw DetailHttpFailure("carmodoo:pocari", status, origin, false, Exception())
            }
            val options = DetailCollectionOptions(7, 2, disclosureLimit = 2)
            val result = CollectDetailJob(cars, control, options, DetailCollectionPolicy(), source).execute()
            assertEquals(1, attempts)
            assertEquals(1, result.remaining)
            assertTrue(cars.writes.isEmpty())
            val next = DefaultJobChainDecider(7).decide(result)
            if (status == 429) {
                assertTrue(next.isEmpty())
                assertEquals(1, control.completed)
                assertEquals(DetailOutcome.PAUSED, result.outcome)
            } else {
                assertEquals("1", next.single().parameters["hop"])
                assertEquals(0, control.completed)
                assertEquals(DetailOutcome.UNAVAILABLE, result.outcome)
            }
        }
    }

    @Test
    fun refreshPauseIsVisibleEvenWithAllNewListingsDeferredOrRefreshOnly() = runTest {
        for (only in listOf(false, true)) {
            val cars = RecordingCars(listOf(draftCar("new"), draftCar("old").copy(detail = carDetail())))
            val control = RecordingControl()
            val source = DetailCarSource {
                if (it.detail == null) throw DetailFallbackPaused(403, DetailSourceUnavailable("paused", Exception()))
                throw DetailHttpFailure("carmodoo:pocari", 429, DetailFailureOrigin.HTTP, true, Exception())
            }
            val options = DetailCollectionOptions(7, 2, disclosureLimit = 150, disclosuresOnly = only)
            val result = CollectDetailJob(cars, control, options, DetailCollectionPolicy(), source).execute()
            val summary = result.message.orEmpty()
            assertTrue(summary.contains("blocked=true"))
            assertTrue(summary.contains("refreshAttempted=1 refreshDeferred=0 refreshBlocked=true"))
            assertTrue(summary.contains("refreshed=0"))
            if (!only) assertTrue(summary.contains("deferred=1 outcome=PAUSED newBlocked=false"))
            assertEquals(DetailOutcome.PAUSED, result.outcome)
            assertTrue(DefaultJobChainDecider(7).decide(result).isEmpty())
            assertEquals(if (only) 0 else 1, control.completed)
            assertTrue(cars.writes.isEmpty() && cars.refreshed.isEmpty())
        }
    }

    @Test
    fun consecutiveIdleHopFuseEndsBlockedChainExactlyOnce() = runTest {
        val control = RecordingControl(doneCount = 2)
        val cars = RecordingCars(listOf(draftCar("blocked")))
        val source = FakeSource(fetch = { error("timeout") })

        val result = CollectDetailJob(
            cars,
            control,
            DetailCollectionOptions(idle = 1),
            DetailCollectionPolicy(maxIdleHops = 2),
            source,
        ).execute()

        assertEquals(1, result.remaining)
        assertEquals(2, result.idleHops)
        assertTrue(result.chainEnded)
        assertEquals(2, result.chainsDone)
        assertEquals(1, control.completed)
        assertTrue(cars.saved.isEmpty())
    }

    @Test
    fun maxHopFuseEndsChainEvenWhenBlockedWorkRemains() = runTest {
        val control = RecordingControl()
        val source = FakeSource(fetch = { error("blocked") })

        val result = CollectDetailJob(
            RecordingCars(listOf(draftCar("one"))),
            control,
            DetailCollectionOptions(hop = 4),
            DetailCollectionPolicy(maxHops = 4),
            source,
        ).execute()

        assertTrue(result.chainEnded)
        assertEquals(1, result.remaining)
        assertEquals(1, control.completed)
    }

    @Test
    fun stopFlagReturnsWithoutReadingCarsOrAdvancingCompletionCounter() = runTest {
        val cars = RecordingCars(listOf(draftCar("one")))
        val control = RecordingControl(stopped = true)
        val source = FakeSource()

        val result = CollectDetailJob(cars, control, DetailCollectionOptions(), DetailCollectionPolicy(), source).execute()

        assertTrue(result.stopped)
        assertTrue(cars.scans.isEmpty())
        assertTrue(source.fetched.isEmpty())
        assertEquals(0, control.completed)
    }

    @Test
    fun cancellationIsNotTreatedAsIpBlockingOrChainCompletion() = runTest {
        val cancelled = CancellationException("shutdown")
        val cars = RecordingCars(listOf(draftCar("one")))
        val control = RecordingControl()
        val source = FakeSource(fetch = { throw cancelled })

        val thrown = assertFailsWith<CancellationException> {
            CollectDetailJob(cars, control, DetailCollectionOptions(), DetailCollectionPolicy(), source).execute()
        }

        assertEquals(cancelled.message, thrown.message)
        assertTrue(cars.writes.isEmpty())
        assertEquals(0, control.completed)
    }

    @Test
    fun cancellationWhileParsingNeverDeactivatesCar() = runTest {
        val cancelled = CancellationException("parse cancelled")
        val cars = RecordingCars(listOf(draftCar("one")))
        val control = RecordingControl()
        val source = FakeSource(parse = { throw cancelled })

        val thrown = assertFailsWith<CancellationException> {
            CollectDetailJob(cars, control, DetailCollectionOptions(), DetailCollectionPolicy(), source).execute()
        }

        assertEquals(cancelled.message, thrown.message)
        assertTrue(cars.writes.isEmpty())
        assertEquals(0, control.completed)
    }

    @Test
    fun refreshesOnlyDueMatchingActiveRowsAfterNewDetails() = runTest {
        val fresh = carDetail().copy(options = listOf("열선"), disclosureCheckedAt = Instant.now())
        val old = draftCar("old").copy(detail = carDetail())
        val cars = RecordingCars(
            listOf(
                old,
                draftCar("new"),
                draftCar("recent").copy(detail = fresh),
                draftCar("inactive").copy(isActive = false, detail = carDetail()),
                draftCar("changed").copy(detail = carDetail().copy(presentationNumber = "2")),
                draftCar("failed").copy(detail = carDetail()),
            ),
        )
        val source = FakeSource(parse = { if (it.decodeToString() == "failed") error("bad detail") else fresh })
        val options = DetailCollectionOptions(disclosureLimit = 4)
        val result = CollectDetailJob(cars, RecordingControl(), options, DetailCollectionPolicy(), source).execute()
        assertEquals(0, result.remaining)
        assertEquals("new", source.fetched.first())
        assertEquals(setOf("new", "old", "changed", "failed"), source.fetched.toSet())
        assertEquals(listOf(old to fresh), cars.refreshed)
        assertEquals(listOf("new"), cars.saved.map { it.carNumber })
    }

    @Test
    fun boundedBackfillLeavesNewDetailsAndChainAlone() = runTest {
        val existing = listOf("a", "b").map { draftCar(it).copy(detail = carDetail()) }
        val cars = RecordingCars(existing + draftCar("new"))
        val control = RecordingControl()
        val source = FakeSource(parse = { carDetail().copy(disclosureCheckedAt = Instant.now()) })
        val options = DetailCollectionOptions(disclosureLimit = 1, disclosuresOnly = true)
        CollectDetailJob(cars, control, options, DetailCollectionPolicy(), source).execute()
        assertEquals(1, cars.refreshed.size)
        assertEquals(1, source.fetched.size)
        assertEquals(0, control.completed)
        assertTrue(cars.writes.isEmpty())
    }

    private class FakeSource(
        private val fetch: (String) -> ByteArray = { it.toByteArray() },
        private val parse: (ByteArray) -> CarDetail = { carDetail() },
    ) : DetailCarSource {
        val fetched = mutableListOf<String>()

        override suspend fun collect(car: Car): CarDetail {
            fetched += car.detailPageNum
            val bytes = try {
                fetch.invoke(car.detailPageNum)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                throw DetailSourceUnavailable("fetch failed", e)
            }
            return parse.invoke(bytes)
        }
    }
}
