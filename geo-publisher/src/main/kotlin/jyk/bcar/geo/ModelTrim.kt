package jyk.bcar.geo

import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import com.fasterxml.jackson.module.kotlin.readValue

private val missingTrims = setOf("", "-", "미확인", "미등록", "정보없음", "기타")

// The source stores the complete title in "model". Match the source's detailed
// model names, not just the first word or a model family from the upload form.
private val sourceModels by lazy {
    resource("vehicle-models.json").use { stream ->
        jacksonObjectMapper()
            .readValue<Map<String, List<String>>>(stream)
            .mapValues { (_, names) -> names.sortedByDescending(String::length) }
    }
}

internal fun modelAndTrim(manufacturer: String, title: String, explicitTrim: String): Pair<String, String> {
    if (explicitTrim.isNotBlank()) return title to explicitTrim.trim().takeUnless { it in missingTrims }.orEmpty()
    val model = sourceModels[manufacturer]?.firstOrNull { title == it || title.startsWith("$it ") }
        ?: return title to ""
    // A longer model can be a complete title by itself (e.g. 포터II 일렉트릭).
    // Preserve the source spelling and all grade, engine, seat and drive qualifiers.
    val trim = title.removePrefix(model).trim()
    if (trim in missingTrims) return title to ""
    return model to trim
}
