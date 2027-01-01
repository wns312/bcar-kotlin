package jyk.bcar.geo

import com.fasterxml.jackson.databind.ObjectMapper
import java.io.EOFException
import java.io.InputStream
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.security.DigestInputStream
import java.security.MessageDigest
import java.util.Comparator
import java.util.HexFormat
import java.util.concurrent.Callable
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.zip.ZipException

internal const val INVENTORY_PAGE_SIZE = 24
internal val savedAssets = listOf("assets/saved.css", "assets/saved.js")

internal class StaticPublisher(
    private val json: ObjectMapper,
    private val privateR2: Boolean = false,
    private val publicR2: Boolean = false,
    private val openAsset: (String) -> InputStream,
) {
    fun write(
        input: PublicCatalog,
        output: Path,
        reusedInspectionViews: Set<String> = emptySet(),
        reusedDetails: Set<String> = emptySet(),
    ): Int {
        require(reusedInspectionViews.containsAll(reusedDetails)) { "A reused detail requires a pinned report" }
        if (reusedInspectionViews.isNotEmpty()) {
            val zipViews = input.listings
                .filter { it.inspectionArchive?.snapshot != null }
                .map(PublicListing::id)
                .toSet()
            require((privateR2 || publicR2) && zipViews.containsAll(reusedInspectionViews)) {
                "Reused views must belong to listings with a verified ZIP descriptor"
            }
        }
        val destination = output.toAbsolutePath().normalize()
        require(!Files.exists(destination, LinkOption.NOFOLLOW_LINKS)) { "Output directory already exists: $destination" }
        val parent = Files.createDirectories(checkNotNull(destination.parent))
        val stage = Files.createTempDirectory(parent, ".geo-catalog-")

        try {
            val inspectionWriter = ArchivedInspectionPublisher(openAsset)

            fun renderReport(entry: PublicListing): String? {
                val archive = entry.inspectionArchive ?: return null
                if (entry.id in reusedInspectionViews) return inspectionWriter.reuse(entry.id)
                try {
                    return inspectionWriter.write(archive, stage.resolve(entry.inspectionViewerPath))
                } catch (failure: Exception) {
                    // Reject malformed documents. Abort the release on storage or unexpected failures.
                    if ((!privateR2 && !publicR2) ||
                        (failure !is IllegalArgumentException && failure !is ZipException && failure !is EOFException)
                    ) {
                        throw failure
                    }
                    return null
                }
            }

            // Detail pages only depend on their own listing. Write each body immediately, without
            // retaining every report in memory while determining the final public inventory.
            val details = SiteRenderer(
                input,
                json,
                hideUnavailableReports = privateR2 || publicR2,
                publicSite = publicR2,
                r2Details = privateR2 || publicR2,
            )

            fun writeDisclosure(html: String): String {
                // Match geo_preview_release.fingerprint so staff can retrieve the exact
                // document pinned by an archived detail, even after a dealer changes.
                val bytes = "text/html; charset=utf-8\u0000$html".encodeToByteArray()
                val key = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))
                val path = "cars/disclosures/$key.html"
                if (!Files.exists(stage.resolve(path))) writeText(stage, path, html)
                return path
            }

            fun writeListing(entry: PublicListing): Boolean {
                // In public mode this is reached only after all eligibility and price checks.
                if (entry.id in reusedDetails) return true
                val body = renderReport(entry)
                if (publicR2 && body == null) return false
                val listing = if (body == null) entry.copy(inspectionArchive = null) else entry
                if (listing.inspectionArchive == null) {
                    for (page in listing.inspectionReportPages) {
                        val digest = MessageDigest.getInstance("SHA-256")
                        copy(stage, listing.inspectionPagePath(page.file), DigestInputStream(openAsset(page.file), digest))
                        require(HexFormat.of().formatHex(digest.digest()) == page.sha256) { "Inspection page integrity check failed" }
                    }
                }
                val html = if (publicR2) {
                    val trade = writeDisclosure(details.tradeDisclosure(listing.seller))
                    val report = details.separateNotifier(checkNotNull(body), ::writeDisclosure)
                    details.detail(listing, report, trade)
                } else {
                    details.detail(listing, body)
                }
                writeText(stage, "${listing.path}index.html", html)
                return true
            }

            // All shared pages, structured data and consultation IDs must use the final set.
            val catalog = if (publicR2) {
                val eligible = input.listings.filter { entry ->
                    val tradeReady = when (entry.seller["trade"]) {
                        "직접매도" -> !input.business["name"].isNullOrBlank()
                        "매매알선" -> !entry.seller["ownerDealer"].isNullOrBlank()
                        else -> false
                    }
                    val disclosuresReady = !entry.registrationNumber.isNullOrBlank() &&
                        !entry.presentationNumber.isNullOrBlank() &&
                        entry.modelYear != null &&
                        entry.options.isNotEmpty() &&
                        entry.disclosureCheckedAt != null &&
                        entry.hasSeizure != null &&
                        entry.hasMortgage != null
                    tradeReady && disclosuresReady && entry.inspectionArchive?.snapshot != null
                }
                // Decide before rendering any report so a held vehicle has no public assets.
                // Preserve the original disclosure gate, then withhold pending values
                // from every customer projection, including discovery and comparisons.
                val reviewed = eligible.map { if (it.optionReviewRequired) it.copy(options = emptyList()) else it }
                input.copy(listings = screenPublicPrices(reviewed).filter(::writeListing))
            } else {
                input
            }
            val renderer = if (publicR2) SiteRenderer(catalog, json, publicSite = true) else details
            writeText(stage, "styles.css", siteStyles)
            for (asset in staticAssets) {
                copy(stage, asset, resource("static/$asset"))
            }
            if (catalog.sample) copy(stage, "assets/hero.webp", resource("sample/hero.webp"))

            for (photo in catalog.listings.flatMap(PublicListing::photos).distinctBy(PublicPhoto::file)) {
                if (privateR2 || publicR2) {
                    require(archivedFile.matches(photo.file) && photo.tile == null) { "Invalid archived photo" }
                } else {
                    copy(stage, photo.path, openAsset(photo.file))
                }
            }
            writeText(stage, "index.html", renderer.home())
            for (group in renderer.themes) {
                writeText(stage, group.theme.path + "index.html", renderer.themePage(group))
            }
            writeText(stage, "cars/index.html", renderer.inventory("../"))
            if (catalog.listings.size > INVENTORY_PAGE_SIZE || renderer.themes.isNotEmpty()) {
                writeInventoryIndex(stage, catalog, renderer.themes)
            }
            if (privateR2) {
                Executors.newFixedThreadPool(minOf(4, Runtime.getRuntime().availableProcessors())).use { pool ->
                    pool.invokeAll(catalog.listings.map { listing -> Callable { writeListing(listing) } }).forEach { result ->
                        try {
                            result.get()
                        } catch (failure: ExecutionException) {
                            throw failure.cause ?: failure
                        }
                    }
                }
            } else if (!publicR2) {
                catalog.listings.forEach { writeListing(it) }
            }
            if (catalog.consultationInbox || catalog.analyticsEnabled) {
                val mode = when {
                    publicR2 -> "public"
                    privateR2 -> "review"
                    else -> "local"
                }
                val admin = resource("static/admin/index.html")
                    .bufferedReader()
                    .use { it.readText() }
                    .replace("{{inventoryMode}}", mode)
                    .replace("{{listingNumbers}}", json.writeValueAsString(catalog.listingNumbers).replace("<", "\\u003c"))
                val agent = if (publicR2) resource("static/admin/agent.html").bufferedReader().use { it.readText() } else ""

                fun dashboard(portal: String, files: String, agentTitle: String) = admin
                    .replace("{{agent}}", agent)
                    .replace("{{agentTitle}}", agentTitle)
                    .replace("{{portal}}", portal)
                    .replace("{{files}}", files)

                writeText(stage, "admin/index.html", dashboard("admin", "/", "운영 도우미"))
                if (publicR2) {
                    writeText(stage, "staff/dashboard.html", dashboard("staff", "/staff/", "담당자 도우미"))
                    for (file in staffAssets) {
                        copy(stage, file, resource("static/$file"))
                    }
                }
                for (file in pagesAssets) {
                    copy(stage, file, resource("static/$file"))
                }
            }
            if (catalog.consultationInbox) {
                writeText(stage, "_geo-listings.json", json.writeValueAsString(catalog.listings.map(PublicListing::id)))
            }
            writeText(stage, "sitemap.xml", renderer.sitemap())
            if (publicR2) {
                writeText(stage, "robots.txt", renderer.robots())
            } else if (privateR2) {
                writeText(stage, "robots.txt", "User-agent: *\nDisallow: /\n")
            }
            Files.move(stage, destination)
            return catalog.listings.size
        } finally {
            if (Files.exists(stage)) {
                Files.walk(stage).use { paths -> paths.sorted(Comparator.reverseOrder()).forEach(Files::delete) }
            }
        }
    }

    // Page navigation fetches only the current slice. Filters need the full searchable projection.
    private fun writeInventoryIndex(stage: Path, catalog: PublicCatalog, themes: List<ThemeSelection>) {
        val rows = catalog.listings.map { car ->
            mapOf(
                "car" to car.id,
                "number" to catalog.listingNumbers[car.id],
                "make" to car.manufacturer,
                "name" to car.name,
                "trim" to car.trim,
                "body" to car.body,
                "fuel" to car.fuel,
                "year" to car.modelYear,
                "price" to car.priceManwon,
                "km" to car.mileageKm,
                "photo" to car.photos.firstOrNull()?.cardFile(publicR2),
            )
        }
        for ((theme) in themes) {
            val subset = rows.filterIndexed { index, _ -> theme.matches(catalog.listings[index]) }
            writeText(stage, theme.path + "catalog.json", json.writeValueAsString(subset))
        }
        if (rows.size <= INVENTORY_PAGE_SIZE) return
        writeText(stage, "cars/catalog.json", json.writeValueAsString(rows))
        rows.chunked(INVENTORY_PAGE_SIZE).forEachIndexed { index, page ->
            if (index > 0) writeText(stage, "cars/pages/${index + 1}.json", json.writeValueAsString(page))
        }
    }

    private fun copy(stage: Path, relative: String, stream: InputStream) {
        stream.use {
            val target = stage.resolve(relative)
            Files.createDirectories(target.parent)
            Files.copy(it, target)
        }
    }

    private fun writeText(stage: Path, relative: String, content: String) {
        val path = stage.resolve(relative)
        Files.createDirectories(path.parent)
        Files.writeString(path, content)
    }

    private companion object {
        val archivedFile = Regex("[a-f0-9]{64}\\.(jpg|png|webp)")
        val staticAssets = listOf(
            "app.js",
            "assets/pretendard.woff2",
            "assets/pretendard-license.txt",
            "assets/chakey-ui.woff2",
            "assets/chakey-catch.svg",
            "assets/chakey-symbol.svg",
            "assets/chakey-search.svg",
            "assets/chakey-192.png",
            "assets/liberation-license.txt",
            "assets/bcar-themes.webp",
            "assets/drive/drive-dog.svg",
            "assets/drive/find-mini.svg",
            "assets/drive/key-mini.svg",
            "assets/drive/talk-mini.svg",
            "assets/drive/tape.svg",
            "assets/drive/pop.svg",
            "assets/drive/touch-icon.png",
            "assets/makes/license.txt",
        ) + Theme.entries.map { "assets/drive/${it.slug}.svg" } +
            savedAssets + makeLogos.values.distinct().map { "assets/makes/$it.png" }
        val staffAssets = listOf(
            "staff/login.html",
            "staff/login.js",
            "admin/accounts.html",
            "admin/accounts.js",
            "admin/platform-admins.html",
            "admin/platform-admins.js",
            "admin/platform-admins.css",
            "admin/agent.js",
            "assets/staff.css",
            "assets/staff.webmanifest",
        )
        val pagesAssets = listOf(
            "_routes.json",
            "admin.js",
            "admin.css",
            "admin/alerts.js",
            "admin/traffic.js",
            "assets/admin.webmanifest",
            "assets/chakey-512.png",
        )
    }
}

internal fun resource(path: String): InputStream = checkNotNull(PublicCatalog::class.java.getResourceAsStream("/$path")) {
    "Missing publisher resource: $path"
}

internal val inspectionStyles = resource("static/inspection.css").bufferedReader().use { it.readText() }
internal val siteStyles = listOf(
    resource("static/styles.css").bufferedReader().use { it.readText() },
    inspectionStyles,
    resource("static/drive.css").bufferedReader().use { it.readText() },
).joinToString("\n")
