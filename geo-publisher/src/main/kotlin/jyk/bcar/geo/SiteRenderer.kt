package jyk.bcar.geo

import com.fasterxml.jackson.databind.ObjectMapper
import java.text.NumberFormat
import java.util.Locale

internal class SiteRenderer(
    private val catalog: PublicCatalog,
    private val json: ObjectMapper,
) {
    private val templateNames = listOf("page", "inventory", "card", "feature", "detail")
    private val templates = templateNames.associateWith { resource("templates/$it.html").use { stream -> stream.reader().readText() } }
    private val escapedCatalogLabel = if (catalog.sample) "디자인 시안 · 예시 매물" else "공개 검토본"

    fun inventory(base: String): String {
        val featured = if (catalog.sample) catalog.listings.firstOrNull { it.id == "p4c8w2" } else catalog.listings.firstOrNull()
        val hero = when {
            catalog.sample -> "assets/hero.webp"
            featured != null -> featured.photos.first().path
            else -> null
        }
        val contents = render(
            "inventory",
            base,
            mapOf(
                "cards" to catalog.listings.joinToString("\n") { render("card", base, vehicle(it, base)) },
                "count" to catalog.listings.size.toString(),
                "locality" to escape(catalog.locality),
                "region" to escape(catalog.region),
                "catalogLabel" to escapedCatalogLabel,
                "heroArt" to heroArt(base, hero),
                "featureLink" to (featured?.let { render("feature", base, vehicle(it, base)) } ?: ""),
                "initialEmpty" to if (catalog.listings.isEmpty()) "" else " hidden",
            ),
        )
        val items = catalog.listings.mapIndexed { index, listing ->
            mapOf("@type" to "ListItem", "position" to index + 1, "name" to listing.name, "url" to canonical(listing.path))
        }
        val title = "${catalog.locality} 중고차 매물"
        return page(
            base,
            title,
            "${title}의 차량 사진, 가격과 주행거리를 비교해 보세요.",
            "cars/",
            contents,
            mapOf(
                "@type" to "ItemList",
                "itemListElement" to items,
            ),
        )
    }

    fun detail(listing: PublicListing): String {
        val base = "../../"
        val values = vehicle(listing, base) + mapOf(
            "city" to escape(listing.city),
            "serviceArea" to escape(catalog.serviceArea),
            "specs" to specs(listing),
            "locationNote" to if (catalog.sample) "시안에 표시한 예시 지역입니다." else "",
            "photoCaption" to if (catalog.sample) "디자인 시안용 예시 사진" else "",
        )
        val url = canonical(listing.path)
        val product = buildMap<String, Any> {
            put("@type", listOf("Car", "Product"))
            put("name", listing.name)
            put("brand", mapOf("@type" to "Brand", "name" to listing.manufacturer))
            put("model", listing.model)
            put("url", url)
            put("dateVehicleFirstRegistered", listing.firstRegistration.toString())
            put("fuelType", listing.fuel)
            put("mileageFromOdometer", mapOf("@type" to "QuantitativeValue", "value" to listing.mileageKm, "unitCode" to "KMT"))
            put(
                "offers",
                mapOf(
                    "@type" to "Offer",
                    "price" to listing.priceKrw,
                    "priceCurrency" to "KRW",
                    "availability" to "https://schema.org/InStock",
                    "url" to url,
                ),
            )
            if (!catalog.sample) put("image", listing.photos.map { canonical(it.path) })
        }
        return page(
            base,
            "${listing.name} 중고차",
            "${listing.name}의 가격, 차량 제원과 소재지를 확인하세요.",
            listing.path,
            render("detail", base, values),
            product,
            listing,
        )
    }

    fun sitemap(): String = buildString {
        appendLine("<?xml version=\"1.0\" encoding=\"UTF-8\"?>")
        appendLine("<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">")
        for (path in listOf("cars/") + catalog.listings.map(PublicListing::path)) {
            appendLine("  <url><loc>${escape(canonical(path))}</loc></url>")
        }
        appendLine("</urlset>")
    }

    private fun page(
        base: String,
        title: String,
        description: String,
        path: String,
        contents: String,
        schema: Map<String, Any>,
        detail: PublicListing? = null,
    ): String = render(
        "page",
        base,
        mapOf(
            "pageTitle" to "${escape(title)} | BCAR",
            "description" to escape(description),
            "canonical" to escape(canonical(path)),
            "structuredData" to json.writeValueAsString(mapOf("@context" to "https://schema.org") + schema).replace("<", "\\u003c"),
            "bodyClass" to if (detail == null) "catalog" else "detail-page",
            "bodyAttributes" to (detail?.let { "data-vehicle=\"${it.id}\"" } ?: ""),
            "consultOptions" to (detail?.let(::listOf) ?: catalog.listings).joinToString("") {
                "<option value=\"${it.id}\">${escape(it.name)} · ${number(it.priceManwon)}만 원</option>"
            },
            "consultDisabled" to if (catalog.listings.isEmpty()) " disabled" else "",
            "consultDestination" to (catalog.consultationUrl?.let { " data-destination=\"${escape(it.toASCIIString())}\"" } ?: ""),
            "consultHint" to if (catalog.consultationUrl == null) {
                "미리보기에서 선택한 내용은 전송되지 않습니다."
            } else {
                "공통 상담 창구로 이동할 때 선택한 매물 번호와 문의 항목을 전달합니다."
            },
            "consultSubmit" to if (catalog.consultationUrl == null) "상담 내용 미리보기" else "상담 창구 열기",
            "footerNotice" to if (catalog.sample) "디자인 시안 · 모든 차량 사진, 가격, 소재지는 예시입니다." else "공개 검토본",
            "contents" to contents,
        ),
    )

    private fun heroArt(base: String, path: String?): String {
        val style = if (path == null) "" else " style=\"background-image:url('$base$path')\""
        return "<div class=\"hero-art\" aria-hidden=\"true\"$style></div>"
    }

    private fun vehicle(listing: PublicListing, base: String): Map<String, String> = mapOf(
        "id" to listing.id,
        "name" to escape(listing.name),
        "trim" to escape(listing.trim),
        "keywords" to escape("${listing.name} ${listing.trim} ${listing.body} ${listing.fuel}"),
        "priceRaw" to listing.priceManwon.toString(),
        "price" to number(listing.priceManwon),
        "mileageRaw" to listing.mileageKm.toString(),
        "mileage" to number(listing.mileageKm),
        "year" to listing.firstRegistration.year.toString(),
        "body" to escape(listing.body),
        "fuel" to escape(listing.fuel),
        "catalogLabel" to escapedCatalogLabel,
        "primaryPhoto" to photo(listing.photos.first(), base),
    )

    private fun photo(photo: PublicPhoto, base: String): String {
        val src = "$base${photo.path}"
        val alt = escape(photo.alt)
        val tile = photo.tile ?: return "<img class=\"vehicle-photo vehicle-image\" src=\"$src\" alt=\"$alt\" decoding=\"async\">"
        return "<div class=\"vehicle-photo photo-tile ${tile.cssClass}\" role=\"img\" aria-label=\"$alt\" " +
            "style=\"background-image:url('$src')\"></div>"
    }

    private fun specs(listing: PublicListing): String {
        val registered = listing.firstRegistration
        return listOf(
            "제조사" to listing.manufacturer,
            "모델명" to listing.model,
            "트림" to listing.trim,
            "최초 등록" to "${registered.year}년 ${registered.monthValue}월",
            "주행거리" to "${number(listing.mileageKm)}km",
            "연료" to listing.fuel,
            "변속기" to listing.transmission,
            "차량 색상" to listing.color,
            "승차 정원" to listing.seats?.let { "${it}인승" }.orEmpty(),
            "동력원" to listing.engine,
        ).filter { it.second.isNotBlank() }.joinToString("") { (name, value) -> "<div><dt>$name</dt><dd>${escape(value)}</dd></div>" }
    }

    private fun canonical(path: String): String = catalog.baseUrl.resolve(path).toASCIIString()

    private fun render(name: String, base: String, values: Map<String, String>): String = placeholder.replace(templates.getValue(name)) {
        val key = it.groupValues[1]
        if (key == "base") base else values.getValue(key)
    }

    private fun number(value: Int): String = NumberFormat.getIntegerInstance(Locale.KOREA).format(value)

    private companion object {
        val placeholder = Regex("\\{\\{([a-zA-Z]+)}}")

        fun escape(value: String): String = buildString(value.length) {
            for (c in value) {
                append(
                    when (c) {
                        '&' -> "&amp;"
                        '<' -> "&lt;"
                        '>' -> "&gt;"
                        '"' -> "&quot;"
                        '\'' -> "&#39;"
                        else -> c.toString()
                    },
                )
            }
        }
    }
}
