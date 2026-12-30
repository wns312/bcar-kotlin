package jyk.bcar.asset

import jyk.bcar.automation.job.act.sources.CharSet
import java.nio.charset.Charset

internal enum class DetailMiss {
    INVALID_LISTING_ID,
    HTTP_404,
    HTTP_410,
    PATH_MISMATCH,
    LISTING_ID_MISMATCH,
    UNSUPPORTED_CHARSET,
    INVALID_DOCUMENT,
    INVALID_PATH_NOTICE,
    MISSING_DETAIL_BOX,
    MISSING_SUMMARY,
    SOLD,
    PLATE_FIELD_MISSING_OR_AMBIGUOUS,
    INVALID_PLATE,
    PLATE_MISMATCH,
    EXTRACTOR_INVALID_ARGUMENT,
    EXTRACTOR_MISSING_VALUE,
    NO_VALID_ASSETS,
    NO_SHARED_PHOTO,
    INVALID_REPORT_URL,
}

/** Owned by one sequential shard. Only bounded labels enter the counters, never raw headers or page text. */
internal class MirrorDiagnostics(
    private val site: CarmodooAssetSite,
) {
    private val misses = mutableMapOf<DetailMiss, Int>()
    private val encodings = mutableMapOf<String, Int>()
    var attempts = 0
    var found = 0
    var jmeLinks = 0
    var fallbackAttempts = 0
    var fallbackFound = 0

    fun miss(reason: DetailMiss): Nothing? {
        misses.merge(reason, 1, Int::plus)
        return null
    }

    // Detection is diagnostic only. Keep the selected decoder and all existing identity checks.
    fun encoding(header: String?, meta: String?, decoder: Charset?, bytes: ByteArray, html: String?) {
        val detected = try {
            CharSet.detect(bytes).charsetName
        } catch (_: IllegalStateException) {
            "INVALID"
        }
        val selected = family(decoder?.name())
        val mismatch = family(detected) != selected
        val replaced = html?.contains('\uFFFD') == true
        val key = "header=${family(header)},meta=${family(meta)},selected=$selected," +
            "detected=$detected,mismatch=$mismatch,replaced=$replaced"
        encodings.merge(key, 1, Int::plus)
    }

    private fun family(name: String?) = when (name?.lowercase()) {
        null -> "NONE"
        "utf8", "utf-8" -> "UTF-8"
        "euc-kr", "ks_c_5601-1987", "ms949", "x-windows-949", "cp949" -> "KR"
        else -> "OTHER"
    }

    fun drain(): String {
        val summary = "source=${site.sourceKey} attempts=$attempts found=$found misses=${misses.values.sum()} " +
            "fallbackAttempts=$fallbackAttempts fallbackFound=$fallbackFound reasons=$misses jmeLinks=$jmeLinks encodings=$encodings"
        attempts = 0
        found = 0
        jmeLinks = 0
        fallbackAttempts = 0
        fallbackFound = 0
        misses.clear()
        encodings.clear()
        return summary
    }
}
