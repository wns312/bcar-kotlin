package jyk.bcar.geo

import com.fasterxml.jackson.databind.ObjectMapper
import java.io.InputStream
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.util.Comparator

internal class StaticPublisher(
    private val json: ObjectMapper,
    private val openAsset: (String) -> InputStream,
) {
    fun write(catalog: PublicCatalog, output: Path) {
        val destination = output.toAbsolutePath().normalize()
        require(!Files.exists(destination, LinkOption.NOFOLLOW_LINKS)) { "Output directory already exists: $destination" }
        val parent = Files.createDirectories(checkNotNull(destination.parent))
        val stage = Files.createTempDirectory(parent, ".geo-catalog-")

        try {
            val renderer = SiteRenderer(catalog, json)
            for (asset in staticAssets) {
                copy(stage, asset, resource("static/$asset"))
            }
            if (catalog.sample) copy(stage, "assets/hero.webp", resource("sample/hero.webp"))

            for (photo in catalog.listings.flatMap(PublicListing::photos).distinctBy(PublicPhoto::file)) {
                copy(stage, photo.path, openAsset(photo.file))
            }
            writeText(stage, "index.html", renderer.inventory("./"))
            writeText(stage, "cars/index.html", renderer.inventory("../"))
            for (listing in catalog.listings) {
                for (file in listing.inspectionReportPages) {
                    copy(stage, listing.inspectionPagePath(file), openAsset(file))
                }
                writeText(stage, "${listing.path}index.html", renderer.detail(listing))
            }
            writeText(stage, "sitemap.xml", renderer.sitemap())
            Files.move(stage, destination)
        } finally {
            if (Files.exists(stage)) {
                Files.walk(stage).use { paths -> paths.sorted(Comparator.reverseOrder()).forEach(Files::delete) }
            }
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
        val staticAssets = listOf("styles.css", "app.js", "assets/pretendard.woff2", "assets/pretendard-license.txt")
    }
}

internal fun resource(path: String): InputStream = checkNotNull(PublicCatalog::class.java.getResourceAsStream("/$path")) {
    "Missing publisher resource: $path"
}
