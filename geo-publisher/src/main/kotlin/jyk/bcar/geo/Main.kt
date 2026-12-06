package jyk.bcar.geo

import com.fasterxml.jackson.databind.DeserializationFeature
import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import com.fasterxml.jackson.module.kotlin.readValue
import java.nio.file.Files
import java.nio.file.LinkOption
import kotlin.io.path.Path

fun main(args: Array<String>) {
    val usage = "Usage: geo-publisher --sample <new-output-dir> or geo-publisher <catalog.json> <approved-asset-dir> <new-output-dir>"
    if (args.contentEquals(arrayOf("--help"))) {
        println(usage)
        return
    }

    val sample = args.firstOrNull() == "--sample"
    require(args.size == if (sample) 2 else 3) { usage }
    val json = jacksonObjectMapper().disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
    val source = if (sample) resource("sample/catalog.json") else Files.newInputStream(Path(args[0]))
    val input = source.use { json.readValue<CatalogInput>(it) }
    val catalog = CatalogProjector(sample).project(input)
    val output = Path(args.last())

    StaticPublisher(json) { file ->
        if (sample) {
            resource("sample/$file")
        } else {
            val asset = Path(args[1]).resolve(file)
            require(Files.isRegularFile(asset, LinkOption.NOFOLLOW_LINKS)) { "Missing approved asset: $file" }
            Files.newInputStream(asset, LinkOption.NOFOLLOW_LINKS)
        }
    }.write(catalog, output)
    println("Generated ${catalog.listings.size} listing pages in ${output.toAbsolutePath().normalize()}")
}
