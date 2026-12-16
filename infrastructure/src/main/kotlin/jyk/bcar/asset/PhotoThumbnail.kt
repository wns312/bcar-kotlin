package jyk.bcar.asset

import java.util.concurrent.TimeUnit

// The container runs the same Pillow encoder as the publisher. No vehicle
// identifiers, source URLs, credentials or persistent image files are needed.
internal fun encodeCardThumbnail(bytes: ByteArray): ByteArray {
    val process = ProcessBuilder("/usr/bin/python3", "-I", "/app/photo_thumbnail.py")
        .apply { environment().clear() }
        .redirectError(ProcessBuilder.Redirect.DISCARD)
        .start()
    process
        .onExit()
        .orTimeout(6, TimeUnit.SECONDS)
        .exceptionally { process.destroyForcibly() }
    try {
        process.outputStream.use { it.write(bytes) }
        val encoded = process.inputStream.use { it.readNBytes(MAX_CARD_BYTES + 1) }
        check(encoded.size in 1..MAX_CARD_BYTES && process.waitFor() == 0) { "Photo encoding failed" }
        return encoded
    } finally {
        if (process.isAlive) process.destroyForcibly()
    }
}

internal const val MAX_CARD_BYTES = 1024 * 1024
