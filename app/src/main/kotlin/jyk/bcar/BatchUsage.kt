package jyk.bcar

import java.nio.file.Path
import java.util.Timer
import kotlin.concurrent.schedule
import kotlin.io.path.exists
import kotlin.io.path.readText
import kotlin.math.ceil
import kotlin.math.roundToLong

// Include Playwright, Chromium and thumbnail workers. JVM counters alone miss those processes.
internal class ContainerCounters(
    private val root: Path = Path.of("/sys/fs/cgroup"),
) {
    private val unified = root.resolve("cgroup.controllers").exists()
    private val cpuV1 = listOf("cpuacct", "cpu,cpuacct", "cpuacct,cpu").firstOrNull {
        root.resolve("$it/cpuacct.usage").exists()
    }

    private fun read(file: String): String? = runCatching { root.resolve(file).readText().trim() }.getOrNull()

    fun cpuMicros(): Long? =
        if (unified) {
            read("cpu.stat")
                ?.lineSequence()
                ?.firstOrNull { it.startsWith("usage_usec ") }
                ?.substringAfter(' ')
                ?.toLongOrNull()
        } else {
            cpuV1?.let { read("$it/cpuacct.usage")?.toLongOrNull()?.div(1000) }
        }

    fun memoryBytes(): Long? = read(if (unified) "memory.current" else "memory/memory.usage_in_bytes")?.toLongOrNull()

    fun peakBytes(): Long? = read(if (unified) "memory.peak" else "memory/memory.max_usage_in_bytes")?.toLongOrNull()
}

internal class BatchUsage(
    private val counters: ContainerCounters,
    private val clock: () -> Long = System::nanoTime,
) {
    private val started = clock()
    private val initialCpu = counters.cpuMicros()
    private var lastTime = started
    private var lastCpu = initialCpu
    private var peakCpu: Long? = null
    private var sampledBytes = counters.memoryBytes()
    private var samples = 0
    private var overHalf = 0

    @Synchronized
    fun sample() {
        val now = clock()
        counters.memoryBytes()?.let { sampledBytes = maxOf(sampledBytes ?: 0L, it) }
        val cpu = counters.cpuMicros() ?: return
        val previous = lastCpu ?: return
        if (now > lastTime && cpu >= previous) {
            val interval = milliCores(cpu - previous, now - lastTime)
            peakCpu = maxOf(peakCpu ?: 0L, interval)
            if (interval > 500) overHalf++
            samples++
            lastTime = now
            lastCpu = cpu
        }
    }

    // Microseconds of CPU time / nanoseconds of elapsed time, expressed in thousandths of one core.
    private fun milliCores(micros: Long, nanos: Long) = (micros * 1_000_000.0 / nanos).roundToLong()

    @Synchronized
    fun summary(job: String, completed: Boolean): String {
        val elapsed = clock() - started
        val cpu = counters.cpuMicros()
        val avg = if (initialCpu != null && cpu != null && cpu >= initialCpu && elapsed > 0) {
            milliCores(cpu - initialCpu, elapsed)
        } else {
            null
        }
        val peak = counters.peakBytes()
        val bytes = listOfNotNull(peak, sampledBytes, counters.memoryBytes()).maxOrNull()
        val mib = bytes?.let { ceil(it / 1048576.0).toLong() }
        return "BCAR_BATCH_USAGE job=$job completed=$completed elapsedMs=${elapsed / 1_000_000} " +
            "avgMilliCpu=$avg peakIntervalMilliCpu=$peakCpu intervals=$samples overHalf=$overHalf " +
            "peakMiB=$mib kernelPeak=${peak != null}"
    }

    companion object {
        fun jobType(args: Array<String>): String =
            when (val job = args.firstOrNull { it.startsWith("--job=") }?.substringAfter('=')) {
                "collect-draft", "collect-detail", "assign-cars", "preview-assign-cars", "sync-upload", "collect-category" -> job
                "asset-sync" -> when {
                    "--asset-incremental=true" !in args -> "asset-sync"
                    "--asset-inspection-report=true" in args -> "asset-report-incremental"
                    else -> "asset-incremental"
                }
                else -> "other"
            }

        fun start(args: Array<String>): Monitor? {
            if (System.getenv("AWS_BATCH_JOB_ID").isNullOrBlank()) return null
            return runCatching { Monitor(jobType(args), BatchUsage(ContainerCounters())) }.getOrNull()
        }
    }

    class Monitor(
        private val job: String,
        private val usage: BatchUsage,
    ) {
        private val timer = Timer("batch-usage", true).apply {
            schedule(5000L, 5000L) { runCatching { usage.sample() } }
        }

        fun finish(completed: Boolean) {
            // Do not let telemetry change the job's exit status or trigger a retry.
            runCatching {
                timer.cancel()
                println(usage.summary(job, completed))
            }
        }
    }
}
