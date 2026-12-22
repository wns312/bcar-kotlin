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

internal class StaticPublisher(
    private val json: ObjectMapper,
    private val privateR2: Boolean = false,
    private val publicR2: Boolean = false,
    private val openAsset: (String) -> InputStream,
) {
    fun write(input: PublicCatalog, output: Path, reusedInspectionViews: Set<String> = emptySet()): Int {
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

            fun renderReport(entry: PublicListing): PublicListing {
                val archive = entry.inspectionArchive ?: return entry
                if (entry.id in reusedInspectionViews) return entry
                try {
                    inspectionWriter.write(archive, stage.resolve(entry.inspectionViewerPath))
                    return entry
                } catch (failure: Exception) {
                    // Reject malformed documents. Abort the release on storage or unexpected failures.
                    if ((!privateR2 && !publicR2) ||
                        (failure !is IllegalArgumentException && failure !is ZipException && failure !is EOFException)
                    ) {
                        throw failure
                    }
                    return entry.copy(inspectionArchive = null)
                }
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
                input.copy(listings = screenPublicPrices(eligible).filter { renderReport(it).inspectionArchive != null })
            } else {
                input
            }
            val renderer = SiteRenderer(catalog, json, hideUnavailableReports = privateR2 || publicR2, publicSite = publicR2)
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
            val writeListing = { entry: PublicListing ->
                val listing = if (publicR2) entry else renderReport(entry)
                val inspectionPages = if (listing.inspectionArchive == null) listing.inspectionReportPages else emptyList()
                for (page in inspectionPages) {
                    val digest = MessageDigest.getInstance("SHA-256")
                    copy(stage, listing.inspectionPagePath(page.file), DigestInputStream(openAsset(page.file), digest))
                    require(HexFormat.of().formatHex(digest.digest()) == page.sha256) { "Inspection page integrity check failed" }
                }
                writeText(stage, "${listing.path}index.html", renderer.detail(listing))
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
            } else {
                catalog.listings.forEach(writeListing)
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
                writeText(stage, "admin/index.html", admin.replace("{{portal}}", "admin").replace("{{files}}", "/"))
                if (publicR2) {
                    writeText(stage, "staff/dashboard.html", admin.replace("{{portal}}", "staff").replace("{{files}}", "/staff/"))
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
            "styles.css",
            "app.js",
            "assets/pretendard.woff2",
            "assets/pretendard-license.txt",
            "assets/bcar-heading.woff2",
            "assets/bcar-themes.webp",
        )
        val staffAssets = listOf(
            "staff/login.html",
            "staff/login.js",
            "admin/accounts.html",
            "admin/accounts.js",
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
            "assets/bcar-192.png",
            "assets/bcar-512.png",
        )
    }
}

internal fun resource(path: String): InputStream = checkNotNull(PublicCatalog::class.java.getResourceAsStream("/$path")) {
    "Missing publisher resource: $path"
}
