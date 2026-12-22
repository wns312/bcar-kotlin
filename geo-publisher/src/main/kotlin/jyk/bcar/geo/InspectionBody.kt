package jyk.bcar.geo

import org.jsoup.Jsoup
import org.jsoup.nodes.Document
import org.jsoup.nodes.Element
import org.jsoup.nodes.TextNode
import org.jsoup.safety.Cleaner
import org.jsoup.safety.Safelist

/** The only markup allowed to cross from the archive (or a pinned preview) into a detail page. */
internal object InspectionBody {
    private val cleaner = Cleaner(
        Safelist
            .none()
            .addTags("h3", "h4", "p", "div", "br", "strong", "mark", "ol", "ul", "li", "dl", "dt", "dd")
            .addTags("table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td")
            .addAttributes("td", "colspan", "rowspan")
            .addAttributes("th", "colspan", "rowspan"),
    )
    private val hidden = Regex("""(?i)(display\s*:\s*none|visibility\s*:\s*hidden)""")
    private val payment = Regex(
        """(?:♣\s*)?(?:성능\s*)?(?:보험료\s*)?(?:(?:납부|입금|송금)\s*)?(?:계\s*좌|예\s*금\s*주|입금처|송금처)[^♣\[\n]*♣?""",
    )
    private val account = Regex("""(?<!\d)(?:\d{2,6}[- ]\d{2,6}[- ]\d{3,8}(?:[- ]\d{1,4})?|\d{11,16})(?!\d)""")
    private val odometer = Regex("""현재\s*주행거리\s*\[?\s*([\d,]+)\s*km\s*]?""", RegexOption.IGNORE_CASE)
    private val reference = Regex("""\s*(\(유의사항\s*4\.?\s*참조\))""")
    private val wheel = Regex("eac_[56]([1-5])_1")
    private val sides = listOf("운전석 전", "운전석 후", "동반석 전", "동반석 후", "응급")

    fun fromArchive(source: Document, media: Element?): String {
        source.select("[hidden], [aria-hidden=true], template, noscript, iframe, object, embed, svg, math").remove()
        source.select("[style]").filter { hidden.containsMatchIn(it.attr("style")) }.forEach(Element::remove)
        if (source.selectFirst("table.fuc_normal") != null) source.select("table.fuc_print").remove()
        InspectionForm(source).populate(media)
        source.select("script, style, button, input[type=hidden]").remove()
        source.select("h1, h2").tagName("h3")
        source.select("span.name1, span.name2").after(" ")
        source.select("img[alt]").forEach { it.replaceWith(TextNode(it.attr("alt"))) }
        source.select("select").forEach { field ->
            val selected = field.select("option[selected]").eachText()
            field.replaceWith(TextNode(selected.joinToString(", ").ifBlank { "미선택" }))
        }
        source.select("textarea").forEach { it.replaceWith(TextNode(it.text().ifBlank { "미기재" })) }
        source.select("input:not([type=checkbox]):not([type=radio])").forEach {
            val value = if (it.attr("type").lowercase() in listOf("", "text", "number", "date")) it.`val`() else ""
            it.replaceWith(TextNode(value.ifBlank { "미기재" }))
        }
        resolveChoices(source)
        for (heading in source.select("th")) {
            val text = heading.text()
            if ("사고이력" in text) {
                val note = reference.find(text) ?: continue
                val result = heading.nextElementSibling() ?: continue
                heading.text(text.removeRange(note.range))
                result.appendText(" ${note.groupValues[1]}")
            }
        }
        for (cell in source.select("td")) {
            val text = cell.text()
            if (text == "미선택 ( )") cell.text("미선택")
            if (text.isBlank() || text == "만원") cell.text("미기재")
            if (odometer.containsMatchIn(text)) cell.text(odometer.replace(text, "점검 당시 주행거리 $1km"))
        }
        // Keep each wide form table scrollable independently on narrow screens.
        source.select("table").wrap("<div></div>")
        return clean(source)
    }

    fun fromPreview(detail: String, id: String): String {
        val page = Jsoup.parse(detail)
        require(page.body().attr("data-vehicle") == id) { "Mismatched preview listing" }
        val article = page.select("#inspection-report > .inspection-pages > article.inspection-sheet").singleOrNull()
        requireNotNull(article) { "Missing verified inspection body in preview" }
        val report = Document.createShell("")
        report.body().appendChild(article)
        return clean(report)
    }

    private fun resolveChoices(source: Document) {
        val labels = source.select("label[for]").associateBy { it.attr("for") }
        val groups = source.select("input").groupBy {
            val container = it.closest("td, th, p, h3, li, dd, div, body")
            container to it.attr("name")
        }
        for ((group, inputs) in groups) {
            val cell = group.first ?: continue
            val selected = inputs.filter { it.hasAttr("checked") }
            if (inputs.all { wheel.matches(it.id()) }) {
                val positions = selected.map { checkNotNull(wheel.matchEntire(it.id())).groupValues[1].toInt() }
                cell.text(positions.joinToString(", ") { sides[it - 1] }.ifBlank { "미선택" })
                continue
            }
            for (input in inputs) {
                val wrapper = input.closest("label")
                val label = wrapper ?: labels[input.id()]
                val target = label ?: input
                val caption = when {
                    label != null -> label.text()
                    cell.tagName() == "h3" -> adjacentCaption(input).removeSuffix(" 선택")
                    else -> adjacentCaption(input)
                }
                if (wrapper == null && label != null) input.remove()
                val choice = caption.ifBlank { input.attr("aria-label").ifBlank { input.`val`() } }
                when {
                    input in selected -> {
                        val mark = Element("mark").text(choice.ifBlank { "선택" })
                        target.replaceWith(mark)
                        mark.after(TextNode(" "))
                    }
                    selected.isEmpty() && input == inputs.first() -> {
                        val prefix = if (inputs.size == 1 && choice.isNotBlank()) "$choice " else ""
                        target.replaceWith(TextNode("${prefix}미선택 "))
                    }
                    else -> target.remove()
                }
            }
        }
    }

    // Some options are bare text siblings. Leave the closing parenthesis and subsequent prose intact.
    private fun adjacentCaption(input: Element): String {
        var sibling = input.nextSibling()
        while (sibling is TextNode && sibling.isBlank) sibling = sibling.nextSibling()
        if (sibling is Element && sibling.tagName() in setOf("span", "strong", "b") && sibling.selectFirst("input") == null) {
            sibling.remove()
            return sibling.text()
        }
        val text = sibling as? TextNode ?: return ""
        val value = text.text().replace('\u00a0', ' ').trim()
        val end = value.indexOf(')').takeIf { it >= 0 && '(' !in value.substring(0, it) } ?: value.length
        text.text(if (end < value.length) value.substring(end) + " " else "")
        return value.take(end).trimEnd(',', ' ')
    }

    private fun redact(text: String) = account.replace(payment.replace(text, " "), "[번호 비공개]")

    private fun clean(source: Document): String {
        val safe = cleaner.clean(source)
        safe.outputSettings().prettyPrint(false)
        for (cell in safe.select("[rowspan], [colspan]")) {
            for (name in listOf("rowspan", "colspan")) {
                if ((cell.attr(name).toIntOrNull() ?: 0) !in 1..100) cell.removeAttr(name)
            }
        }
        // Work on whole fields so inline tags cannot split a bank instruction or account number.
        for (field in safe.body().getAllElements()) {
            if (field.children().any { it.isBlock }) {
                field.textNodes().forEach { it.text(redact(it.wholeText)) }
                continue
            }
            val text = field.wholeText()
            val filtered = redact(text)
            if (filtered != text) field.text(filtered.trim().ifBlank { "비공개" })
        }
        require(safe.body().text().isNotBlank()) { "Empty inspection report" }
        return safe.body().html()
    }
}
