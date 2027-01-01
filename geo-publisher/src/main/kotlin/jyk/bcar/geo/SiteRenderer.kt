package jyk.bcar.geo

import com.fasterxml.jackson.databind.ObjectMapper
import org.jsoup.Jsoup
import org.jsoup.nodes.Element
import java.net.URLEncoder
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
    private val r2Details: Boolean = false,
) {
    private val checkedTime = DateTimeFormatter.ofPattern("yyyy.MM.dd HH:mm").withZone(ZoneId.of("Asia/Seoul"))
    private val templateNames = listOf(
        "page",
        "home",
        "theme",
        "recommendations",
        "inventory",
        "card",
        "detail",
        "inspection-report",
        "inspection-sheet",
    )
    private val templates = templateNames.associateWith { resource("templates/$it.html").use { stream -> stream.reader().readText() } }
    private val assetVersion = MessageDigest.getInstance("SHA-256").run {
        resource("static/app.js").use { update(it.readBytes()) }
        update(siteStyles.toByteArray())
        for (asset in savedAssets) resource("static/$asset").use { update(it.readBytes()) }
        HexFormat.of().formatHex(digest(), 0, 8)
    }
    private val escapedCatalogLabel = when {
        catalog.sample -> "디자인 시안 · 예시 매물"
        publicSite -> ""
        else -> "공개 검토본"
    }
    val themes by lazy { selectThemes(catalog.listings) }
    private val paged = catalog.listings.size > INVENTORY_PAGE_SIZE
    private val inventoryCount = number(catalog.listings.size)
    private val consultDisabled = if (catalog.listings.isEmpty()) " disabled" else ""

    private val bodyTypes by lazy {
        val priority = listOf("SUV", "경차", "RV", "세단", "소형차", "준중형차", "중형차", "대형차", "스포츠카", "픽업", "승합차", "화물차", "특장차", "버스")
        filterOptions(priority) { it.body }
    }
    private val fuels by lazy {
        filterOptions(listOf("전기", "하이브리드", "휘발유", "경유", "LPG", "수소", "겸용", "CNG")) { it.fuel }
    }

    private fun filterOptions(priority: List<String>, value: (PublicListing) -> String): List<String> {
        val available = catalog.listings.mapTo(mutableSetOf(), value)
        return priority.filter { it in available } + (available - priority).sorted()
    }

    private fun optionLabel(value: String): String = when (value) {
        "전기" -> "전기차"
        "수소" -> "수소차"
        "픽업" -> "픽업트럭"
        else -> escape(value)
    }

    private fun quickLinks(base: String): String {
        val shortcuts = listOf("SUV", "전기", "경차", "하이브리드", "RV", "화물차")
        return shortcuts.filter { it in bodyTypes || it in fuels }.joinToString("") { value ->
            val key = if (value in fuels) "fuel" else "kind"
            """<a href="${base}cars/?$key=$value#inventory">${optionLabel(value)}</a>"""
        }
    }

    private fun vehicleFilter(key: String, label: String, options: List<String>): String {
        if (options.isEmpty()) return ""
        val buttons = options.joinToString("") { value ->
            """<button type="button" data-$key="${escape(value)}" aria-pressed="false">${optionLabel(value)}</button>"""
        }
        return """
            <div class="filter-group" role="group" aria-label="$label" data-filter="$key">
              <span>$label</span>
              <div id="$key-options" class="filter-options">
                <button type="button" data-$key="" aria-pressed="true">전체</button>$buttons
              </div>
              <button type="button" class="filter-expand" aria-label="$label 더보기" aria-expanded="false" aria-controls="$key-options">
                <span>더보기</span><svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m6 9 6 6 6-6"/></svg>
              </button>
            </div>
            """.trimIndent()
    }

    private fun filterLabel(theme: Theme): String = "${number(theme.budget)}만 원 이하" +
        (theme.maxKm?.let { " · ${it / 10000}만 km 이하" } ?: "")

    private fun themeLinks(base: String): String {
        if (themes.isEmpty()) return ""
        val links = themes.joinToString("") { (theme, total) ->
            """
            <a href="$base${theme.path}" data-theme="${theme.slug}" class="theme-tile">
              <span class="theme-count" data-price-bound>${number(total)}대 ›</span>
              <span><strong>${theme.title}</strong><small>${filterLabel(theme)}</small></span>
            </a>
            """.trimIndent()
        }
        return """
            <section class="wrap theme-section" id="themes" aria-labelledby="theme-heading">
              <div class="discovery-heading"><h2 id="theme-heading">테마관</h2>
                <a href="${base}cars/#inventory">전체 매물 ›</a></div>
              <div class="grid theme-grid">$links</div>
              <small class="art-note">연출 이미지입니다.</small>
            </section>
            """.trimIndent()
    }

    private fun inventoryLink(base: String): String =
        """<a class="inventory-link" href="${base}cars/#inventory">전체 매물 보기 <strong>${inventoryCount}대</strong> ›</a>"""

    private fun recommendations(base: String, group: ThemeSelection? = null): String {
        val batches = if (group == null) {
            homeRounds(themes)
        } else {
            listOf(group.picks.map { group.theme to it }).filter { it.isNotEmpty() }
        }
        if (batches.isEmpty()) return ""
        val reasonLabel = if (group == null) "✓" else "추천 ·"
        val rounds = batches.mapIndexed { index, batch ->
            val items = batch.joinToString("") { (theme, car) ->
                val properties = vehicle(car, base, card = true, deferred = index > 0)
                render(
                    "card",
                    base,
                    properties + mapOf(
                        "discovery" to """ data-pick="${theme.slug}"""",
                        "reason" to """<p class="pick-reason">$reasonLabel ${escape(theme.reason(car))}</p>""",
                    ),
                )
            }
            val hidden = if (index > 0) " hidden" else ""
            """<div class="grid pick-grid"$hidden>$items</div>"""
        }
        val more = if (rounds.size > 1) {
            """<button type="button" class="btn secondary pick-more" hidden>다른 추천 매물 보기 <span aria-live="polite">1 / ${rounds.size}</span></button>"""
        } else {
            ""
        }
        return render(
            "recommendations",
            base,
            mapOf(
                "inventoryLink" to if (group == null) inventoryLink(base) else "",
                "rounds" to rounds.joinToString(""),
                "more" to more,
            ),
        )
    }

    fun home(): String {
        val base = "./"
        val description = "중고차 가격과 연식, 주행거리를 비교하고 차량별 점검 기록을 확인해 보세요."
        val content = recommendations(base).ifEmpty {
            val fallback = fallbackListings(catalog.listings)
            if (fallback.isEmpty()) {
                ""
            } else {
                val grid = cards(fallback, base, home = true)
                """
                <section class="wrap recommendations">
                  <div class="discovery-heading"><h2>매물 둘러보기</h2>${inventoryLink(base)}</div>
                  <div class="grid home-grid">$grid</div>
                </section>
                """.trimIndent()
            }
        }
        val contents = render(
            "home",
            base,
            mapOf(
                "themes" to themeLinks(base),
                "quickLinks" to quickLinks(base),
                "recommendations" to content,
                "total" to inventoryCount,
                "empty" to if (catalog.listings.isEmpty()) "<p class=\"home-empty\">현재 공개된 매물이 없습니다.</p>" else "",
                "previewLabel" to if (publicSite) "" else "$escapedCatalogLabel · ",
            ),
        )
        return page(
            base,
            "$SITE_NAME 중고차",
            description,
            "",
            contents,
            mapOf(
                "@type" to "WebSite",
                "name" to SITE_NAME,
                "alternateName" to "ChaKey Catch",
                "url" to canonical(""),
                "description" to description,
            ),
        )
    }

    fun themePage(group: ThemeSelection): String {
        val theme = group.theme
        val base = "../../../"
        val title = "${theme.title} 중고차 | ${filterLabel(theme)}"
        val description = "$title. ${theme.buyingTip}"
        val contents = render(
            "theme",
            base,
            mapOf(
                "title" to theme.title,
                "criteria" to filterLabel(theme),
                "count" to number(group.total),
                "slug" to theme.slug,
                "tip" to theme.buyingTip,
                "query" to escape(theme.query),
                "recommendations" to recommendations(base, group).ifEmpty {
                    val samples = catalog.listings.filter(theme::matches).take(THEME_PICK_COUNT)
                    """<section class="wrap recommendations"><h2 id="pick-heading">테마 매물</h2>""" +
                        """<div class="grid pick-grid">${cards(samples, base)}</div></section>"""
                },
            ),
        )
        return page(
            base,
            title,
            description,
            theme.path,
            contents,
            mapOf(
                "@type" to "CollectionPage",
                "name" to title,
                "url" to canonical(theme.path),
                "description" to description,
                "isPartOf" to mapOf("@type" to "WebSite", "name" to SITE_NAME, "url" to canonical("")),
            ),
            theme = theme,
        )
    }

    fun inventory(base: String): String {
        val makes = catalog.listings.groupingBy { it.manufacturer }.eachCount()
        val orderedMakes = makeLogos.keys.filter { it in makes } + (makes.keys - makeLogos.keys).sorted()
        val first = catalog.listings.take(INVENTORY_PAGE_SIZE)
        val firstIds = first.mapTo(mutableSetOf()) { it.id }
        // Embed only the additional cards needed for the two origin tabs. These go through
        // the same public price rewrite as the main grid, without fetching extra photos.
        val extra = if (paged) {
            listOf("domestic", "imported").flatMap { origin ->
                catalog.listings
                    .asSequence()
                    .filter { vehicleOrigin(it.manufacturer) == origin }
                    .take(INVENTORY_PAGE_SIZE)
                    .filterNot { it.id in firstIds }
                    .toList()
            }
        } else {
            emptyList()
        }
        val years = catalog.listings
            .mapNotNull { it.modelYear }
            .distinct()
            .sortedDescending()
        val contents = render(
            "inventory",
            base,
            mapOf(
                "cards" to cards(first, base),
                "originCards" to extra.joinToString("\n") {
                    render("card", base, vehicle(it, base, card = true, deferred = true))
                },
                "count" to inventoryCount,
                "catalogLabel" to escapedCatalogLabel,
                "makeOptions" to orderedMakes.joinToString("") { make ->
                    val logo = makeLogos[make]?.let { """ data-logo="${base}assets/makes/$it.png"""" }.orEmpty()
                    val label = escape(make)
                    val origin = vehicleOrigin(make)
                    val count = makes.getValue(make)
                    """<option value="$label" data-origin="$origin" data-count="$count"$logo>$label</option>"""
                },
                "yearOptions" to years.joinToString("") { """<option value="$it">${it}년식부터</option>""" },
                "vehicleFilters" to vehicleFilter("kind", "차종", bodyTypes) + vehicleFilter("fuel", "연료", fuels),
                "yearDisabled" to if (years.isEmpty()) " disabled" else "",
                "initialEmpty" to if (catalog.listings.isEmpty()) "" else " hidden",
            ),
        )
        val items = first.mapIndexed { index, listing ->
            mapOf("@type" to "ListItem", "position" to index + 1, "name" to listing.fullName, "url" to canonical(listing.path))
        }
        val title = "중고차 매물"
        return page(
            base,
            title,
            "$title ${inventoryCount}대. 국산차·수입차, 차종, 연료, 제조사, 모델, 트림, 가격, 연식, 주행거리로 검색할 수 있습니다.",
            "cars/",
            contents,
            mapOf(
                "@type" to "ItemList",
                "numberOfItems" to catalog.listings.size,
                "itemListElement" to items,
            ),
        )
    }

    private fun vehicleLinks(listing: PublicListing, base: String): String = buildString {
        val filters = mutableListOf<String>()
        for ((field, value) in listOf("make" to listing.manufacturer, "model" to listing.model, "trim" to listing.trim)) {
            if (value.isBlank()) continue
            filters += "$field=${URLEncoder.encode(value, Charsets.UTF_8)}"
            val path = "${base}cars/?${filters.joinToString("&amp;")}#inventory"
            append("""<a href="$path">${escape(value)}</a>""")
        }
    }

    fun detail(listing: PublicListing, inspectionBody: String? = null, disclosurePath: String? = null): String {
        val base = "../../"
        val values = vehicle(listing, base) + mapOf(
            "vehicleLinks" to vehicleLinks(listing, base),
            "specs" to specs(listing),
            "accident" to listing.accidentStatus.label,
            "simpleRepair" to listing.simpleRepairStatus.label,
            "partRepairs" to partRepairs(listing.partRepairs),
            "options" to vehicleOptions(listing),
            "galleryControls" to galleryControls(listing.photos.size),
            "galleryThumbnails" to galleryThumbnails(listing.photos, base),
            "zoomDisabled" to if (listing.photos.isEmpty()) " disabled" else "",
            "photoCaption" to if (catalog.sample) "<p class=\"photo-caption\">디자인 시안용 예시 사진</p>" else "",
            "inspectionReport" to inspectionReport(listing, base, inspectionBody),
            "inspectionLink" to if (listing.inspectionArchive != null || listing.inspectionReportPages.isNotEmpty()) {
                """<a href="#inspection-report">점검기록부 보기 ›</a>"""
            } else {
                ""
            },
            "seller" to if (publicSite) sellerDetails(checkNotNull(disclosurePath)) else "",
        )
        val url = canonical(listing.path)
        val product = buildMap<String, Any> {
            put("@type", listOf("Car", "Product"))
            put("name", listing.fullName)
            if (listing.trim.isNotBlank()) put("vehicleConfiguration", listing.trim)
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
        val description = "중고차 · $year${listing.fullName}, 주행거리 $mileage, " +
            "최초 등록 ${registered.year}년 ${registered.monthValue}월. $documents."
        return page(
            base,
            "$year${listing.fullName} · $mileage",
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
        for (path in listOf("/admin", "/staff", "/api/", "/reports/", "/cars/disclosures/", "/_geo-")) {
            appendLine("Disallow: $path")
        }
        appendLine("Allow: /")
        appendLine()
        appendLine("Sitemap: ${canonical("sitemap.xml")}")
    }

    fun sitemap(): String = buildString {
        appendLine("<?xml version=\"1.0\" encoding=\"UTF-8\"?>")
        appendLine("<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">")
        for (path in listOf("", "cars/") + themes.map { it.theme.path } + catalog.listings.map(PublicListing::path)) {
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
        theme: Theme? = null,
    ): String = render(
        "page",
        base,
        mapOf(
            "assetQuery" to assetQuery(detail),
            "robots" to if (publicSite) "index,follow" else "noindex,nofollow",
            "stylesheet" to if (path.isEmpty() && publicSite) {
                // Home can paint from its first response without blocking on a second authenticated request.
                "<style>$siteStyles</style>"
            } else {
                buildString {
                    append("""<link rel="stylesheet" href="${base}styles.css${assetQuery(detail)}">""")
                    if (path == "cars/") {
                        append("""<link rel="stylesheet" href="${base}assets/saved.css?v=$assetVersion">""")
                        append("""<script src="${base}assets/saved.js?v=$assetVersion" defer></script>""")
                    }
                }
            },
            "pageTitle" to if (path.isEmpty()) escape(title) else "${escape(title)} | $SITE_NAME",
            "description" to escape(description),
            "canonical" to escape(canonical(path)),
            "structuredData" to json.writeValueAsString(mapOf("@context" to "https://schema.org") + schema).replace("<", "\\u003c"),
            "bodyClass" to when {
                path.isEmpty() -> "home-page"
                theme != null -> "theme-page"
                detail == null -> "catalog"
                else -> "detail-page"
            },
            "bodyAttributes" to buildString {
                if (publicSite && (path.isEmpty() || theme != null)) {
                    append("""data-margin-version="${escape(catalog.marginVersion)}" """)
                }
                theme?.let { append("""data-theme-page="${it.slug}" """) }
                detail?.let { append("data-vehicle=\"${it.id}\" ") }
                if (detail == null && (paged || theme != null)) {
                    append("data-inventory-size=\"${catalog.listings.size}\" data-page-size=\"$INVENTORY_PAGE_SIZE\" ")
                }
                if (catalog.analyticsEnabled) append("data-geo-events")
            }.trim(),
            "discoveryLinks" to if (path.isEmpty() && themes.isNotEmpty()) {
                """<a class="nav-discover" href="#themes">테마관</a>""" +
                    if (themes.any { it.picks.isNotEmpty() }) """<a class="nav-discover" data-price-bound href="#picks">추천 매물</a>""" else ""
            } else {
                ""
            },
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
                catalog.analyticsEnabled ->
                    "서비스 개선을 위해 30일간 유지되는 익명 브라우저 ID와 탭별 방문 ID로 유입 경로와 매물 조회·검색·상담 등 이용 기록을 수집합니다. " +
                        "유입 경로가 확인되지 않으면 접속 국가, 기기·브라우저·앱 종류, 등록된 주소 매개변수 이름과 자동화 징후도 수집합니다."
                else -> "공개 검토본"
            },
            "contents" to contents,
        ),
    )

    // Without ?v the Pages handler returns private, no-store and resolves the
    // current release. Shared asset edits therefore leave R2 detail HTML stable.
    private fun assetQuery(detail: PublicListing?): String = if (r2Details && detail != null) "" else "?v=$assetVersion"

    private fun cards(listings: List<PublicListing>, base: String, home: Boolean = false): String =
        listings
            .mapIndexed { index, listing ->
                render("card", base, vehicle(listing, base, card = true, deferred = home && index >= 3))
            }.joinToString("\n")

    private fun displayNumber(listing: PublicListing): String =
        catalog.listingNumbers[listing.id]?.let { it.take(3) + "-" + it.drop(3) } ?: listing.id

    private fun consultOptions(detail: PublicListing?): String = buildString {
        if (detail == null) append("<option value=\"\">문의할 차를 선택해 주세요</option>")
        for (listing in detail?.let(::listOf) ?: catalog.listings.take(INVENTORY_PAGE_SIZE)) {
            val name = escape(listing.fullName)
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
        "make" to escape(listing.manufacturer),
        "name" to escape(listing.name),
        "fullName" to escape(listing.fullName),
        "trim" to escape(listing.trim),
        "keywords" to escape("${listing.name} ${listing.trim} ${listing.body} ${listing.fuel}"),
        "discovery" to "",
        "reason" to "",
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

    private fun inspectionReport(listing: PublicListing, base: String, body: String?): String {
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
            archive != null -> render(
                "inspection-sheet",
                base,
                mapOf("body" to requireNotNull(body), "viewer" to listing.inspectionViewerPath),
            )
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

    private fun sellerGroup(fields: List<Pair<String, String?>>): String {
        val items = fields.joinToString("") { (label, value) ->
            if (value.isNullOrBlank()) "" else "<div><dt>$label</dt><dd>${escape(value)}</dd></div>"
        }
        return if (items.isEmpty()) "" else "<dl>$items</dl>"
    }

    fun tradeDisclosure(seller: Map<String, String>): String {
        val trade = seller.getValue("trade")
        val dealer = seller["ownerDealer"]?.takeIf { trade == "매매알선" }
        val rows = sellerGroup(listOf("매매유형" to trade, "판매상사" to dealer))
        return disclosurePage("매매 정보", "seller", rows)
    }

    // The verified form also names the dealer in the notifier line. Split only the
    // sanitized public copy, leaving the archived viewer and reusable preview intact.
    fun separateNotifier(body: String, write: (String) -> String): String {
        if (!notifier.containsMatchIn(body)) return body
        val report = Jsoup.parseBodyFragment(body)
        report.outputSettings().prettyPrint(false)
        for (cell in report.select("td, p")) {
            if (!notifier.containsMatchIn(cell.text()) || cell.selectFirst("iframe") != null) continue
            val nodes = cell.childNodes().toList()
            val lastLine = nodes.drop(nodes.indexOfLast { it.nodeName() == "br" } + 1)
            val line = Element("div")
            line.appendChildren(lastLine)
            // Some forms wrap the signature in inline markup or add another line after it.
            if (!notifier.containsMatchIn(line.text())) {
                line.empty().appendChildren(nodes)
            }
            val path = write(disclosurePage("성능·상태 고지자", "inspection-sheet", line.outerHtml()))
            cell.append(
                """<div data-nosnippet><iframe class="notifier-info" title="성능·상태 고지자" src="../../$path" sandbox="allow-same-origin"></iframe></div>""",
            )
        }
        return report.body().html()
    }

    private fun disclosurePage(title: String, style: String, rows: String): String =
        """
        <!doctype html>
        <html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
        <meta name="robots" content="noindex,nofollow,nosnippet"><title>$title</title>
        <link rel="stylesheet" href="../../styles.css"></head>
        <body class="$style disclosure">$rows</body></html>
        """.trimIndent()

    private fun sellerDetails(disclosurePath: String): String {
        val shared = catalog.business
        val groups = listOf(
            listOf("매매종사원" to shared["agent"], "사원증번호" to shared["card"]),
            listOf("소속 상사" to shared["name"], "상사 전화" to shared["phone"], "상사 주소" to shared["address"]),
            listOf(
                "매매사업조합" to shared["association"],
                "조합 전화" to shared["associationPhone"],
                "조합 주소" to shared["associationAddress"],
            ),
        )
        val rows = groups.joinToString("", transform = ::sellerGroup)
        return """
            <section class="seller" aria-labelledby="seller-title"><h2 id="seller-title">판매자 정보</h2>
            $rows<div data-nosnippet>
              <iframe class="trade-info" title="매매 정보" src="../../$disclosurePath" sandbox="allow-same-origin"></iframe>
            </div></section>
            """.trimIndent()
    }

    private fun specs(listing: PublicListing): String {
        val registered = listing.firstRegistration
        return listOf(
            "제조사" to listing.manufacturer,
            "모델명" to listing.model,
            "트림" to listing.trim,
            "최초 등록" to "${registered.year}년 ${registered.monthValue}월",
            "매물 주행거리" to "${number(listing.mileageKm)}km",
            "연료" to listing.fuel,
            "변속기" to listing.transmission,
            "차량 색상" to listing.color,
            "승차 정원" to listing.seats?.let { "${it}인승" }.orEmpty(),
            "동력원" to listing.engine,
            "자동차등록번호" to listing.registrationNumber.orEmpty(),
            "제시신고번호" to listing.presentationNumber.orEmpty(),
            "압류" to listing.hasSeizure?.let { if (it) "있음" else "없음" }.orEmpty(),
            "저당" to listing.hasMortgage?.let { if (it) "있음" else "없음" }.orEmpty(),
            "압류·저당 기준 시각" to listing.disclosureCheckedAt?.let { "${checkedTime.format(it)} (매물 정보 기준)" }.orEmpty(),
        ).filter { it.second.isNotBlank() }.joinToString("") { (name, value) -> "<div><dt>$name</dt><dd>${escape(value)}</dd></div>" }
    }

    private fun partRepairs(repairs: List<PartRepair>): String {
        val items = repairs.mapNotNull { repair ->
            val label = when (repair.code) {
                "X" -> "교환 (X)"
                "W" -> "판금 또는 용접 (W)"
                else -> return@mapNotNull null
            }
            if (repair.part.isBlank()) return@mapNotNull null
            "<li>${escape(repair.part)} · $label</li>"
        }
        return if (items.isEmpty()) "미확인" else items.joinToString("", prefix = "<ul>", postfix = "</ul>")
    }

    private fun vehicleOptions(listing: PublicListing): String {
        if (!listing.optionReviewRequired) return options(listing.options)
        val message = if (publicSite) {
            "등록된 옵션의 장착 여부를 확인하고 있어요. 필요한 옵션은 상담할 때 확인해 주세요."
        } else {
            "서로 다른 차종에 같은 옵션 조합이 등록됐습니다. 아래 항목은 장착 여부가 확인되지 않았습니다."
        }
        val notice = """<p class="option-review" data-option-review="pending"><strong>검수 필요</strong>$message</p>"""
        return if (publicSite) notice else notice + options(listing.options)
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
        const val SITE_NAME = "차키캐치"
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
        val notifier = Regex("""고\s*지\s*자""")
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
