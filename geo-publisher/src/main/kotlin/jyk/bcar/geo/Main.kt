package jyk.bcar.geo

import com.fasterxml.jackson.databind.DeserializationFeature
import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import com.fasterxml.jackson.module.kotlin.readValue
import java.nio.file.Files
import java.nio.file.LinkOption
import kotlin.io.path.Path

fun main(args: Array<String>) {
    val usage = "Usage: geo-publisher --sample <new-output-dir> or " +
        "geo-publisher [--private-r2|--public-r2] <catalog.json> <asset-dir> <new-output-dir>"
    if (args.contentEquals(arrayOf("--help"))) {
        println(usage)
        return
    }

    val sample = args.firstOrNull() == "--sample"
    val privateR2 = args.firstOrNull() == "--private-r2"
    val publicR2 = args.firstOrNull() == "--public-r2"
    val offset = if (privateR2 || publicR2) 1 else 0
    require(args.size == if (sample) 2 else 3 + offset) { usage }
    val json = jacksonObjectMapper().disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
    val source = if (sample) resource("sample/catalog.json") else Files.newInputStream(Path(args[offset]))
    val input = source.use { json.readValue<CatalogInput>(it) }
    require(!publicR2 || input.listings.none { it.inspectionArchive != null }) {
        "Public R2 output accepts reviewed inspection pages only"
    }
    val catalog = CatalogProjector(
        sample,
        allowMissingPhotos = privateR2,
        inspectionSnapshotsOnly = privateR2,
    ).project(input)
    require(privateR2 || input.reusedInspectionViews.isEmpty()) { "Reused report views require private R2 output" }
    val output = Path(args.last())

    if (privateR2) {
        require(catalog.baseUrl.toString() == "https://inventory.bcar-geo-inventory-review.pages.dev/") {
            "Private R2 output requires the authorized inventory review host"
        }
    }
    if (publicR2) {
        require(catalog.baseUrl.toString() == "https://bcarmotors.com/") {
            "Public R2 output requires the BCAR Motors host"
        }
    }
    StaticPublisher(json, privateR2 = privateR2, publicR2 = publicR2) { file ->
        if (sample) {
            resource("sample/$file")
        } else {
            val asset = Path(args[offset + 1]).resolve(file)
            require(Files.isRegularFile(asset, LinkOption.NOFOLLOW_LINKS)) { "Missing approved asset: $file" }
            Files.newInputStream(asset, LinkOption.NOFOLLOW_LINKS)
        }
    }.write(catalog, output, input.reusedInspectionViews)
    println("Generated ${catalog.listings.size} listing pages in ${output.toAbsolutePath().normalize()}")
}
