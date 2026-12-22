package jyk.bcar.geo

import com.fasterxml.jackson.databind.ObjectMapper
import java.security.MessageDigest
import java.text.NumberFormat
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.HexFormat
import java.util.Locale

internal class SiteRenderer(
    private val catalog: PublicCatalog,
    private val json: ObjectMapper,
    private val hideUnavailableReports: Boolean = false,
    private val publicSite: Boolean = false,
) {
    private val checkedTime = DateTimeFormatter.ofPattern("yyyy.MM.dd HH:mm").withZone(ZoneId.of("Asia/Seoul"))
    private val templateNames = listOf("page", "home", "inventory", "card", "detail", "inspection-report")
    private val templates = templateNames.associateWith { resource("templates/$it.html").use { stream -> stream.reader().readText() } }
    private val assetVersion = MessageDigest.getInstance("SHA-256").run {
        for (file in listOf("app.js", "styles.css")) resource("static/$file").use { update(it.readBytes()) }
        HexFormat.of().formatHex(digest(), 0, 8)
    }
    private val escapedCatalogLabel = when {
        catalog.sample -> "디자인 시안 · 예시 매물"
        publicSite -> SITE_NAME
        else -> "공개 검토본"
    }
    private val featured = if (catalog.sample) {
        catalog.listings.firstOrNull { it.id == "p4c8w2" }
    } else {
        catalog.listings.firstOrNull { it.photos.isNotEmpty() }
    }
    private val paged = catalog.listings.size > INVENTORY_PAGE_SIZE
    private val inventoryCount = number(catalog.listings.size)
    private val dealer = if (publicSite) catalog.business["name"]?.takeIf { it.isNotBlank() } ?: "BCAR" else "BCAR"
    private val consultDisabled = if (catalog.listings.isEmpty()) " disabled" else ""

    // Keep the hero separate. Prefer a mix of models, then fill any remaining places in catalog order.
    private fun homeListings(): List<PublicListing> {
        val others = catalog.listings.filterNot { it.id == featured?.id }
        val names = mutableSetOf<String>()
        featured?.let { names.add(it.name) }
        val variety = others
            .asSequence()
            .filter { names.add(it.name) }
            .take(HOME_CARD_COUNT)
            .toList()
        return (variety.asSequence() + others.asSequence()).distinctBy { it.id }.take(HOME_CARD_COUNT).toList()
    }

    fun home(): String {
        val base = "./"
        val description = "$SITE_LOCALITY $dealer 중고차 매물. 차량별 판매가, 연식, 주행거리와 점검 정보를 제공합니다."
        val contents = render(
            "home",
            base,
            mapOf(
                "siteName" to SITE_NAME,
                "homeFeature" to homeFeature(base),
                "cards" to cards(homeListings(), base, home = true),
                "total" to inventoryCount,
                "allListings" to if (catalog.listings.size > HOME_CARD_COUNT) {
                    """<a class="btn secondary home-all" href="${base}cars/#inventory">전체 매물 보기</a>"""
                } else {
                    ""
                },
                "empty" to if (catalog.listings.isEmpty()) "<p class=\"home-empty\">현재 공개된 매물이 없습니다.</p>" else "",
                "previewLabel" to if (publicSite) "" else "$escapedCatalogLabel · ",
                "consultDisabled" to consultDisabled,
            ),
        )
        return page(
            base,
            "$SITE_NAME 매매 | $SITE_LOCALITY $dealer",
            description,
            "",
            contents,
            mapOf("@type" to "WebSite", "name" to SITE_NAME, "url" to canonical(""), "description" to description),
        )
    }

    fun inventory(base: String): String {
        val years = catalog.listings
            .mapNotNull { it.modelYear }
            .distinct()
            .sortedDescending()
        val contents = render(
            "inventory",
            base,
            mapOf(
                "cards" to cards(catalog.listings.take(INVENTORY_PAGE_SIZE), base),
                "count" to inventoryCount,
                "catalogLabel" to escapedCatalogLabel,
                "yearOptions" to years.joinToString("") { """<option value="$it">${it}년식부터</option>""" },
                "sedanHidden" to if (catalog.listings.any { it.body == "세단" }) "" else " hidden",
                "yearDisabled" to if (years.isEmpty()) " disabled" else "",
                "initialEmpty" to if (catalog.listings.isEmpty()) "" else " hidden",
            ),
        )
        val items = catalog.listings.take(INVENTORY_PAGE_SIZE).mapIndexed { index, listing ->
            mapOf("@type" to "ListItem", "position" to index + 1, "name" to listing.name, "url" to canonical(listing.path))
        }
        val title = "$SITE_LOCALITY 중고차 매물"
        return page(
            base,
            title,
            "${dealer}의 $title ${inventoryCount}대. 차량명, 가격, 연식, 주행거리로 검색할 수 있습니다.",
            "cars/",
            contents,
            mapOf(
                "@type" to "ItemList",
                "numberOfItems" to catalog.listings.size,
                "itemListElement" to items,
            ),
        )
    }

    fun detail(listing: PublicListing): String {
        val base = "../../"
        val values = vehicle(listing, base) + mapOf(
            "specs" to specs(listing),
            "options" to options(listing.options),
            "galleryControls" to galleryControls(listing.photos.size),
            "galleryThumbnails" to galleryThumbnails(listing.photos, base),
            "zoomDisabled" to if (listing.photos.isEmpty()) " disabled" else "",
            "photoCaption" to if (catalog.sample) "<p class=\"photo-caption\">디자인 시안용 예시 사진</p>" else "",
            "inspectionReport" to inspectionReport(listing, base),
            "seller" to if (publicSite) sellerDetails(listing.seller) else "",
        )
        val url = canonical(listing.path)
        val product = buildMap<String, Any> {
            put("@type", listOf("Car", "Product"))
            put("name", listing.name)
            put("brand", mapOf("@type" to "Brand", "name" to listing.manufacturer))
            put("model", listing.model)
            put("url", url)
            listing.modelYear?.let { put("vehicleModelDate", it.toString()) }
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
            if (!catalog.sample && listing.photos.isNotEmpty()) put("image", listing.photos.map { canonical(it.path) })
        }
        val year = listing.modelYear?.let { "${it}년식 " }.orEmpty()
        val mileage = "${number(listing.mileageKm)}km"
        val registered = listing.firstRegistration
        val documents = if (listing.inspectionArchive != null || listing.inspectionReportPages.isNotEmpty()) {
            "차량 사진과 성능·상태점검기록부"
        } else {
            "차량 사진과 기본 정보"
        }
        // Only the serving layer knows the selling price after the current margin is applied.
        val description = "$SITE_LOCALITY 중고차 · $year${listing.name}, 주행거리 $mileage, " +
            "최초 등록 ${registered.year}년 ${registered.monthValue}월. $documents."
        return page(
            base,
            "$year${listing.name} · $mileage",
            description,
            listing.path,
            render("detail", base, values),
            product,
            listing,
        )
    }

    fun robots(): String = buildString {
        appendLine("User-agent: *")
        // Some crawlers stop at the first match. Put specific rules first.
        for (path in listOf("/admin", "/staff", "/api/", "/reports/", "/_geo-")) {
            appendLine("Disallow: $path")
        }
        appendLine("Allow: /")
        appendLine()
        appendLine("Sitemap: ${canonical("sitemap.xml")}")
    }

    fun sitemap(): String = buildString {
        appendLine("<?xml version=\"1.0\" encoding=\"UTF-8\"?>")
        appendLine("<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">")
        for (path in listOf("", "cars/") + catalog.listings.map(PublicListing::path)) {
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
            "assetVersion" to assetVersion,
            "robots" to if (publicSite) "index,follow" else "noindex,nofollow",
            "stylesheet" to if (path.isEmpty() && publicSite) {
                // Home can paint from its first response without blocking on a second authenticated request.
                "<style>" + resource("static/styles.css").bufferedReader().use { it.readText() } + "</style>"
            } else {
                """<link rel="stylesheet" href="${base}styles.css?v=$assetVersion">"""
            },
            "pageTitle" to if (path.isEmpty()) escape(title) else "${escape(title)} | BCAR",
            "description" to escape(description),
            "canonical" to escape(canonical(path)),
            "structuredData" to json.writeValueAsString(mapOf("@context" to "https://schema.org") + schema).replace("<", "\\u003c"),
            "bodyClass" to when {
                path.isEmpty() -> "home-page"
                detail == null -> "catalog"
                else -> "detail-page"
            },
            "bodyAttributes" to buildString {
                detail?.let { append("data-vehicle=\"${it.id}\" ") }
                if (detail == null && paged) {
                    append("data-inventory-size=\"${catalog.listings.size}\" data-page-size=\"$INVENTORY_PAGE_SIZE\" ")
                }
                if (catalog.analyticsEnabled) append("data-geo-events")
            }.trim(),
            "homeCurrent" to if (path.isEmpty()) " aria-current=\"page\"" else "",
            "consultSearch" to if (paged && detail == null) consultSearch else "",
            "consultLocked" to if (detail != null) " hidden" else "",
            "consultOptions" to consultOptions(detail),
            "consultDisabled" to consultDisabled,
            "consultFormAttributes" to (
                when {
                    catalog.consultationInbox -> "method=\"dialog\" data-inbox=\"/api/consultations\""
                    catalog.consultationUrl != null -> "method=\"post\" action=\"${escape(catalog.consultationUrl.toASCIIString())}\""
                    else -> "method=\"dialog\""
                }
            ),
            "consultContact" to if (catalog.consultationInbox) consultContact else "",
            "consultHint" to if (!catalog.consultationInbox && catalog.consultationUrl == null) {
                "<p class=\"dialog-note\">입력한 내용은 이 화면에서 미리 볼 수 있습니다.</p>"
            } else {
                ""
            },
            "consultSubmit" to if (catalog.consultationInbox || catalog.consultationUrl != null) "문의 보내기" else "상담 내용 미리보기",
            "business" to if (publicSite) businessDetails() else "",
            "footerNotice" to when {
                catalog.sample -> "디자인 시안 · 차량 사진과 가격은 예시입니다."
                catalog.analyticsEnabled -> "서비스 개선을 위해 30일간 유지되는 익명 브라우저 ID와 탭별 방문 ID로 유입 경로와 매물 조회·검색·상담 등 이용 기록을 수집합니다."
                else -> "공개 검토본"
            },
            "contents" to contents,
        ),
    )

    private fun cards(listings: List<PublicListing>, base: String, home: Boolean = false): String =
        listings
            .mapIndexed { index, listing ->
                render("card", base, vehicle(listing, base, card = true, deferred = home && index >= 3))
            }.joinToString("\n")

    private fun homeFeature(base: String): String {
        val listing = featured ?: catalog.listings.firstOrNull() ?: return ""
        val name = escape(listing.name)
        val image = if (catalog.sample && listing == featured) {
            "<img class=\"vehicle-photo vehicle-image\" src=\"${base}assets/hero.webp\" alt=\"$name\" width=\"1536\" height=\"1024\" fetchpriority=\"high\">"
        } else {
            primaryPhoto(listing, base)
        }
        return """
            <a class="home-image" href="$base${listing.path}" aria-label="$name 상세 보기">
              $image
              <span class="home-image-caption">$name <svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 18 18 6M7 6h11v11"/></svg></span>
            </a>
            """.trimIndent()
    }

    private fun displayNumber(listing: PublicListing): String =
        catalog.listingNumbers[listing.id]?.let { it.take(3) + "-" + it.drop(3) } ?: listing.id

    private fun consultOptions(detail: PublicListing?): String = buildString {
        if (detail == null) append("<option value=\"\">문의할 차를 선택해 주세요</option>")
        for (listing in detail?.let(::listOf) ?: catalog.listings.take(INVENTORY_PAGE_SIZE)) {
            val name = escape(listing.name)
            val year = listing.modelYear?.let { "${it}년식" } ?: "연식 미확인"
            val mileage = "${number(listing.mileageKm)}km"
            val number = catalog.listingNumbers[listing.id].orEmpty()
            append("""<option value="${listing.id}" data-name="$name" data-number="$number" data-year="$year" data-km="$mileage">""")
            append("$year · $mileage · $name · 매물번호 ${displayNumber(listing)}</option>")
        }
    }

    private fun vehicle(
        listing: PublicListing,
        base: String,
        card: Boolean = false,
        deferred: Boolean = false,
    ): Map<String, String> = mapOf(
        "id" to listing.id,
        "listingNumber" to catalog.listingNumbers[listing.id].orEmpty(),
        "displayNumber" to displayNumber(listing),
        "name" to escape(listing.name),
        "trim" to escape(listing.trim),
        "keywords" to escape("${listing.name} ${listing.trim} ${listing.body} ${listing.fuel}"),
        "priceRaw" to listing.priceManwon.toString(),
        "modelYear" to listing.modelYear?.toString().orEmpty(),
        "price" to number(listing.priceManwon),
        "mileageRaw" to listing.mileageKm.toString(),
        "mileage" to number(listing.mileageKm),
        "year" to (listing.modelYear?.let { "${it}년식" } ?: "연식 미확인"),
        "body" to escape(listing.body),
        "fuel" to escape(listing.fuel),
        "catalogLabel" to escapedCatalogLabel,
        "primaryPhoto" to primaryPhoto(listing, base, card, deferred),
    )

    private fun primaryPhoto(listing: PublicListing, base: String, card: Boolean = false, deferred: Boolean = false): String =
        listing.photos.firstOrNull()?.let {
            val image = if (card) it.copy(file = it.cardFile(publicSite)) else it
            photo(image, base, lazy = card, deferred = deferred)
        }
            ?: "<span class=\"vehicle-photo missing-photo\">차량 사진 준비 중</span>"

    private fun photo(photo: PublicPhoto, base: String, lazy: Boolean = false, deferred: Boolean = false): String {
        val src = "$base${photo.path}"
        val alt = escape(photo.alt)
        val loading = if (lazy) " loading=\"lazy\"" else " fetchpriority=\"high\""
        val source = if (deferred) "data-src" else "src"
        val tile = photo.tile
        if (tile == null) {
            return """<img class="vehicle-photo vehicle-image" $source="$src" alt="$alt" decoding="async"$loading>"""
        }
        return "<span class=\"vehicle-photo photo-tile ${tile.cssClass}\" role=\"img\" aria-label=\"$alt\" " +
            "style=\"background-image:url('$src')\"></span>"
    }

    private fun galleryControls(count: Int): String = if (count < 2) {
        ""
    } else {
        """
        <div class="gallery-controls">
          <button type="button" class="gallery-nav gallery-prev" data-photo-step="-1" aria-label="이전 사진">‹</button>
          <span class="gallery-count" data-photo-count aria-live="polite">1 / $count</span>
          <button type="button" class="gallery-nav gallery-next" data-photo-step="1" aria-label="다음 사진">›</button>
        </div>
        """.trimIndent()
    }

    private fun galleryThumbnails(photos: List<PublicPhoto>, base: String): String {
        if (photos.size < 2) return ""

        return buildString {
            appendLine("<div class=\"gallery-thumbnails\" role=\"group\" aria-label=\"차량 사진 선택\">")
            for ((index, image) in photos.withIndex()) {
                append("  <button type=\"button\" class=\"gallery-thumbnail\" data-photo-index=\"$index\"")
                append(" aria-pressed=\"${index == 0}\" aria-label=\"${index + 1}번째 사진\">")
                append(photo(image, base, lazy = true, deferred = true))
                appendLine("</button>")
            }
            append("</div>")
        }
    }

    private fun inspectionReport(listing: PublicListing, base: String): String {
        val archive = listing.inspectionArchive
        val pages = when {
            archive?.original?.contentType == "application/pdf" -> {
                val path = base + listing.inspectionPagePath("original.pdf")
                """<a href="$path" target="_blank" rel="noopener">기록부 PDF 열기<span class="sr-only"> (새 탭)</span></a>"""
            }
            archive != null && archive.original.contentType.startsWith("image/") -> {
                val name = if (archive.original.contentType == "image/png") "original.png" else "original.jpg"
                val path = base + listing.inspectionPagePath(name)
                """<img src="$path" alt="발급된 성능·상태점검기록부" loading="lazy" decoding="async">"""
            }
            archive != null -> {
                val path = base + listing.inspectionViewerPath
                val textOnly = if (archive.snapshot == null) " data-text-only" else ""
                """
                <div class="inspection-sheet" aria-busy="true">
                  <iframe class="inspection-viewer" data-src="$path" title="성능·상태점검기록부" sandbox="allow-scripts" tabindex="-1"$textOnly></iframe>
                  <p role="status">기록부를 불러오는 중입니다.</p>
                </div>
                """.trimIndent()
            }
            listing.inspectionReportPages.isNotEmpty() ->
                listing.inspectionReportPages
                    .mapIndexed { index, page ->
                        val path = "$base${listing.inspectionPagePath(page.file)}"
                        """<img src="$path" alt="성능·상태점검기록부 ${index + 1}쪽" loading="lazy" decoding="async">"""
                    }.joinToString("\n")
            hideUnavailableReports -> return ""
            else -> return """
                <section id="inspection-report" class="inspection-report" aria-labelledby="inspection-title">
                  <h2 id="inspection-title">성능·상태점검기록부</h2>
                  <p class="inspection-unavailable">이 차량의 공식 성능·상태점검기록부가 아직 연결되지 않았습니다.</p>
                </section>
                """.trimIndent()
        }
        return render("inspection-report", base, mapOf("inspectionPages" to pages))
    }

    private fun businessDetails(): String {
        val fields = catalog.business
        if (fields.isEmpty()) return ""
        val labels = listOf(
            "name" to "상호",
            "representative" to "대표자",
            "number" to "사업자등록번호",
            "address" to "주소",
            "phone" to "대표전화",
            "fax" to "팩스",
            "email" to "이메일",
        )
        return labels
            .mapNotNull { (key, label) ->
                fields[key]?.takeIf(String::isNotBlank)?.let { "<div><dt>$label</dt><dd>${escape(it)}</dd></div>" }
            }.joinToString("", "<dl class=\"business-info\">", "</dl>")
    }

    private fun sellerDetails(listingFields: Map<String, String>): String {
        val shared = catalog.business
        val trade = listingFields["trade"]
        val groups = listOf(
            listOf("매매종사원" to shared["agent"], "사원증번호" to shared["card"]),
            listOf("소속 상사" to shared["name"], "상사 전화" to shared["phone"], "상사 주소" to shared["address"]),
            listOf(
                "매매사업조합" to shared["association"],
                "조합 전화" to shared["associationPhone"],
                "조합 주소" to shared["associationAddress"],
            ),
            listOf("매매유형" to trade, "판매상사" to listingFields["ownerDealer"]?.takeIf { trade == "매매알선" }),
        )
        val rows = groups.joinToString("") { fields ->
            val items = fields.joinToString("") { (label, value) ->
                if (value.isNullOrBlank()) "" else "<div><dt>$label</dt><dd>${escape(value)}</dd></div>"
            }
            if (items.isEmpty()) "" else "<dl>$items</dl>"
        }
        if (rows.isEmpty()) return ""
        return """
            <section class="seller" aria-labelledby="seller-title"><h2 id="seller-title">판매자 정보</h2>
            $rows</section>
            """.trimIndent()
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
            "사고 여부" to listing.accidentStatus.label,
            "자동차등록번호" to listing.registrationNumber.orEmpty(),
            "제시신고번호" to listing.presentationNumber.orEmpty(),
            "압류" to listing.hasSeizure?.let { if (it) "있음" else "없음" }.orEmpty(),
            "저당" to listing.hasMortgage?.let { if (it) "있음" else "없음" }.orEmpty(),
            "압류·저당 기준 시각" to listing.disclosureCheckedAt?.let { "${checkedTime.format(it)} (매물 정보 기준)" }.orEmpty(),
        ).filter { it.second.isNotBlank() }.joinToString("") { (name, value) -> "<div><dt>$name</dt><dd>${escape(value)}</dd></div>" }
    }

    private fun options(options: List<String>): String = if (options.isEmpty()) {
        "<p class=\"options-empty\">등록된 옵션 정보가 없습니다.</p>"
    } else {
        options.joinToString("", prefix = "<ul class=\"vehicle-options\">", postfix = "</ul>") { "<li>${escape(it)}</li>" }
    }

    private fun canonical(path: String): String = catalog.baseUrl.resolve(path).toASCIIString()

    private fun render(name: String, base: String, values: Map<String, String>): String = placeholder.replace(templates.getValue(name)) {
        val key = it.groupValues[1]
        if (key == "base") base else values.getValue(key)
    }

    private fun number(value: Int): String = NumberFormat.getIntegerInstance(Locale.KOREA).format(value)

    private companion object {
        const val HOME_CARD_COUNT = 12
        const val SITE_NAME = "BCAR 중고차"
        const val SITE_LOCALITY = "수원"
        val consultSearch =
            """
            <label for="consult-search">차량 검색</label>
            <input type="search" id="consult-search" placeholder="차량명 또는 매물번호" autocomplete="off">
            <p id="consult-matches" class="dialog-note" role="status"></p>
            """.trimIndent()
        val consultContact =
            """
            <label for="consult-contact">연락처</label>
            <input id="consult-contact" name="contact" type="text" maxlength="180" required placeholder="전화번호 또는 이메일">
            <p class="dialog-note">입력하신 전화번호나 이메일로 답변드립니다.</p>
            """.trimIndent()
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
