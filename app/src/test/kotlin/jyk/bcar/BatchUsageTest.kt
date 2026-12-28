package jyk.bcar

import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import kotlin.io.path.createDirectories
import kotlin.io.path.writeText
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class BatchUsageTest {
    @TempDir
    lateinit var root: Path

    private fun write(file: String, value: String) {
        root.resolve(file).apply {
            parent.createDirectories()
            writeText(value)
        }
    }

    @Test
    fun `v2 subtracts baseline, keeps highest interval and includes final partial interval in average`() {
        write("cgroup.controllers", "cpu memory")
        write("cpu.stat", "usage_usec 1000000\nuser_usec 700000")
        write("memory.current", "1048576")
        var now = 0L
        val usage = BatchUsage(ContainerCounters(root)) { now }
        now += 5_000_000_000L
        write("cpu.stat", "usage_usec 5000000")
        usage.sample()
        now += 5_000_000_000L
        write("cpu.stat", "usage_usec 6000000")
        usage.sample()
        now += 2_000_000_000L
        write("cpu.stat", "usage_usec 6400000")
        write("memory.peak", "2097153")
        assertEquals(
            "BCAR_BATCH_USAGE job=collect-detail completed=true elapsedMs=12000 avgMilliCpu=450 " +
                "peakIntervalMilliCpu=800 intervals=2 overHalf=1 peakMiB=3 kernelPeak=true",
            usage.summary("collect-detail", true),
        )
    }

    @Test
    fun `v1 combined cpu controller reports nanoseconds and kernel peak`() {
        write("cpu,cpuacct/cpuacct.usage", "2400000000")
        write("memory/memory.max_usage_in_bytes", "8388608")
        val counters = ContainerCounters(root)
        assertEquals(2_400_000L, counters.cpuMicros())
        assertTrue(BatchUsage(counters).summary("assign-cars", false).contains("peakMiB=8 kernelPeak=true"))
    }

    @Test
    fun `missing kernel peak falls back to samples and unreadable CPU is never zero`() {
        write("memory/memory.usage_in_bytes", "1048576")
        val usage = BatchUsage(ContainerCounters(root))
        write("memory/memory.usage_in_bytes", "4194304")
        usage.sample()
        write("memory/memory.usage_in_bytes", "1048576")
        val summary = usage.summary("sync-upload", false)
        assertTrue(summary.contains("completed=false"))
        assertTrue(summary.contains("avgMilliCpu=null peakIntervalMilliCpu=null intervals=0 overHalf=0 peakMiB=4 kernelPeak=false"))
        assertTrue(BatchUsage(ContainerCounters(root.resolve("absent"))).summary("other", true).contains("peakMiB=null"))
    }

    @Test
    fun `separates asset modes without logging user input`() {
        val args = arrayOf("--job=asset-sync", "--asset-incremental=true", "--user=private")
        assertEquals("asset-incremental", BatchUsage.jobType(args))
        assertEquals("asset-report-incremental", BatchUsage.jobType(args + "--asset-inspection-report=true"))
        assertEquals("other", BatchUsage.jobType(arrayOf("--job=private")))
    }
}
