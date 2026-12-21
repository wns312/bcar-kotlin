package jyk.bcar.automation.job.act.sources

import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.Charset

enum class CharSet(
    val charsetName: String,
) {
    EUC_KR("EUC-KR"),
    UTF_8("UTF-8"),
    MS_949("MS949"),
    ;

    companion object {
        // The list and detail endpoints can migrate independently. Validate the
        // complete body before Jsoup gets a chance to replace undecodable bytes.
        fun detect(bytes: ByteArray): CharSet {
            val bom = bytes.size >= 3 && bytes[0] == 0xef.toByte() && bytes[1] == 0xbb.toByte() && bytes[2] == 0xbf.toByte()
            for (candidate in listOf(UTF_8, EUC_KR, MS_949)) {
                try {
                    val decoded = Charset.forName(candidate.charsetName).newDecoder().decode(ByteBuffer.wrap(bytes))
                    check('\uFFFD' !in decoded) { "Source HTML contains replacement characters" }
                    return candidate
                } catch (_: CharacterCodingException) {
                    if (bom) break
                }
            }
            error("Unsupported or malformed source HTML encoding")
        }
    }
}
