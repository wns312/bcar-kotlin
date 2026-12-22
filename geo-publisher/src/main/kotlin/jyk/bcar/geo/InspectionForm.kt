package jyk.bcar.geo

import com.fasterxml.jackson.core.JsonProcessingException
import com.fasterxml.jackson.databind.DeserializationFeature
import com.fasterxml.jackson.databind.ObjectMapper
import org.jsoup.nodes.Document
import org.jsoup.nodes.Element
import org.jsoup.nodes.TextNode

/** Carmodoo form 82 stores part of the issued state as JSON literals. Never evaluate issuer code. */
internal class InspectionForm(
    private val source: Document,
) {
    private val fields = source.select("[id]").asReversed().associateBy { it.id() }
    private val positions = linkedMapOf<String, String>()
    private var incomplete = false

    fun populate(media: Element?) {
        for (script in source.select("script:not([src])")) {
            val code = script.data()
            for (match in setData.findAll(code)) {
                val (section, literal, type) = match.destructured
                for ((key, value) in values(literal)) {
                    when (type) {
                        "price" -> fields["${section}_price_$key"]?.text("${value}만원")
                        "memo" -> fields["${section}_memo_$key"]?.text(value)
                        else -> checkField(section, key, value)
                    }
                }
            }
            for (match in assignment.findAll(code)) {
                val (name, literal) = match.destructured
                for ((key, value) in values(literal)) {
                    when (name) {
                        "ucEac" -> if (key == "9") fields["eac_9"]?.text("${value}만원") else checkField("eac", key, value)
                        "ucImgOnCheck" -> positions[key] = value
                        "ucAccOutCheck" -> part("accout", key, value)
                        "ucAccBoneCheck" -> if (key in pillars) checkField("accbone", key, value) else part("accbone", key, value)
                    }
                }
            }
        }
        for (image in source.select("img[id^=accout_], img[id^=accbone_]")) {
            val label = image.parent() ?: continue
            val mark = image.attr("alt").ifBlank {
                icon
                    .find(image.attr("src"))
                    ?.groupValues
                    ?.get(1)
                    .orEmpty()
            }
            image.remove()
            if (label.tagName() == "label") label.tagName("div")
            label.appendText(" ")
            if (mark.isBlank()) label.appendText("(표시 미기재)") else label.appendElement("mark").text(description(mark))
            label.appendText(" ")
        }
        for (image in source.select("#repair_wrap_data div[class] > img[alt]")) {
            val key = image.parent()?.className()?.removePrefix("c") ?: continue
            if (fieldKey.matches(key) && image.attr("alt").isNotBlank()) positions.putIfAbsent(key, image.attr("alt"))
        }
        if (media != null) appendMedia(media)
        val diagram = fields["repair_wrap_data"]
        if (diagram != null || positions.isNotEmpty()) {
            val block = diagram ?: source.body().appendElement("div")
            block.empty().appendElement("strong").text("수리 도면 표시")
            if (positions.isEmpty()) block.appendText(" 미기재")
            for ((key, value) in positions) {
                block.appendElement("p").text("도면 위치 $key · ${description(value)}")
            }
        }
        if (incomplete) source.body().prependElement("p").text("일부 점검 표시를 판독할 수 없습니다.")
    }

    // Keep large raster attachments in the separate viewer. Only numeric percentages cross from issuer CSS.
    private fun appendMedia(media: Element) {
        val drawing = source.selectFirst("#repair_wrap_data > img[src]")?.attr("src")
        if (drawing != null && raster.matches(drawing)) {
            media.appendElement("h3").text("수리 도면")
            val figure = media.appendElement("figure")
            figure.appendElement("img").attr("alt", "점검 부위 도면").attr("src", drawing)
            for (style in source.select("style")) {
                for (match in coordinates.findAll(style.data())) {
                    val (key, left, top) = match.destructured
                    val code = positions[key]?.uppercase() ?: continue
                    if (code in codes) figure.appendElement("b").attr("style", "left:$left%;top:$top%").text(code)
                }
            }
        }
        for (photo in source.select("td.img > img[src]")) {
            val src = photo.attr("src")
            if (!raster.matches(src)) continue
            media.appendElement("img").attr("src", src).attr("alt", "점검 장면 촬영 사진")
            photo.replaceWith(TextNode("별도 열람 화면에서 확인"))
        }
    }

    private fun checkField(section: String, key: String, value: String) {
        // A zero without a matching control is not a positive finding.
        fields["${section}_${key}_$value"]?.attr("checked", "")
    }

    private fun part(section: String, key: String, value: String) {
        val field = fields["${section}_$key"]
        if (field != null) {
            field.attr("alt", value)
        } else {
            val group = if (section == "accout") "외판" else "주요 골격"
            source.body().appendElement("p").text("$group $key · ${description(value)}")
        }
    }

    private fun values(literal: String): Map<String, String> {
        if (literal.isBlank()) return emptyMap()
        try {
            val data = json.readTree(literal)
            if (data.isObject) {
                return data
                    .properties()
                    .filter { (key, value) ->
                        fieldKey.matches(key) && (value.isTextual || value.isNumber) && value.asText().isNotBlank()
                    }.associate { it.key to it.value.asText() }
            }
        } catch (_: JsonProcessingException) {
            // Preserve the rest of the form and flag undecodable state.
        }
        incomplete = true
        return emptyMap()
    }

    private fun description(mark: String): String {
        val code = mark.uppercase()
        return codes[code]?.let { "$it ($code)" } ?: "표시 $mark"
    }

    private companion object {
        val raster = Regex("""data:image/(?:png;base64,iVBORw0KGgo|jpeg;base64,/9j/)[A-Za-z0-9+/]+=*""")
        val coordinates = Regex(
            """\.repair_wrap\s+\.c(\d{1,3})\s*\{\s*left:\s*([\d.]{1,6})%;\s*top:\s*(-?[\d.]{1,6})%""",
        )
        val json = ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
        val fieldKey = Regex("""[0-9]{1,4}[ABC]?""")
        val setData = Regex("""(?m)(?:^|[;{])\s*setData\(\s*['"](bc|mac|dc)['"]\s*,\s*'([^'\r\n]*)'\s*(?:,\s*['"](price|memo)['"]\s*)?\)""")
        val assignment = Regex(
            """(?m)(?:^|[;{])\s*(?:(?:var|const|let)\s+)?(ucImgOnCheck|ucAccOutCheck|ucAccBoneCheck|ucEac)\s*=\s*'([^'\r\n]*)'""",
        )
        val pillars = setOf("14A", "14B", "14C")
        val icon = Regex("""/icon_([xwauct])\.png$""", RegexOption.IGNORE_CASE)
        val codes = mapOf("X" to "교환", "W" to "판금 또는 용접", "A" to "흠집", "U" to "요철", "C" to "부식", "T" to "손상")
    }
}
