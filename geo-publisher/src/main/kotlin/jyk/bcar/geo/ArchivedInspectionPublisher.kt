package jyk.bcar.geo

import org.jsoup.Jsoup
import org.jsoup.nodes.DataNode
import org.jsoup.nodes.Document
import org.jsoup.safety.Cleaner
import org.jsoup.safety.Safelist
import java.io.InputStream
import java.nio.file.Files
import java.nio.file.Path
import java.security.MessageDigest
import java.util.HexFormat
import java.util.zip.ZipInputStream

/** Renders a verified archive without publishing its original HTML or ZIP as a site asset. */
internal class ArchivedInspectionPublisher(
    private val openAsset: (String) -> InputStream,
) {
    fun write(archive: InspectionArchiveInput, output: Path) {
        Files.createDirectories(checkNotNull(output.parent))
        val original = read(archive.original)
        val viewer = Document.createShell("")
        viewer.title("성능·상태점검기록부")
        viewer.selectFirst("html")?.attr("lang", "ko")
        viewer.charset(Charsets.UTF_8)
        viewer
            .head()
            .appendElement("meta")
            .attr("name", "robots")
            .attr("content", "noindex,nofollow")
        viewer
            .head()
            .appendElement("meta")
            .attr("name", "referrer")
            .attr("content", "no-referrer")
        viewer
            .head()
            .appendElement("meta")
            .attr("name", "viewport")
            .attr("content", "width=device-width, initial-scale=1")
        viewer
            .head()
            .appendElement("meta")
            .attr("http-equiv", "Content-Security-Policy")
            .attr("content", VIEWER_POLICY)
        viewer.head().appendElement("style").appendChild(DataNode(VIEWER_STYLE))

        when (archive.original.contentType) {
            "text/html", "application/xhtml+xml" -> {
                val snapshot = archive.snapshot
                if (snapshot != null) {
                    val source = offlineDocument(read(snapshot), archive.original.sha256)
                    viewer
                        .body()
                        .appendElement("iframe")
                        .attr("title", "발급된 성능·상태점검기록부")
                        .attr("sandbox", "allow-scripts")
                        .attr("srcdoc", source.outerHtml())
                } else {
                    viewer
                        .body()
                        .appendElement("p")
                        .text("보관된 기록부 원문입니다. 일부 사진과 점검 표시는 이 화면에 표시되지 않을 수 있습니다.")
                    val clean = Cleaner(textOnlyReport).clean(Jsoup.parse(original.inputStream(), null, ""))
                    viewer.body().appendChildren(clean.body().children())
                }
            }
            "application/pdf" -> {
                Files.write(output.resolveSibling("original.pdf"), original)
                viewer
                    .body()
                    .appendElement("a")
                    .attr("href", "./original.pdf")
                    .attr("target", "_blank")
                    .attr("rel", "noopener")
                    .text("기록부 PDF 열기")
            }
            "image/jpeg", "image/png" -> {
                val name = if (archive.original.contentType == "image/png") "original.png" else "original.jpg"
                Files.write(output.resolveSibling(name), original)
                viewer
                    .body()
                    .appendElement("img")
                    .attr("src", "./$name")
                    .attr("alt", "발급된 성능·상태점검기록부")
            }
            else -> error("Unsupported inspection archive content type")
        }

        Files.writeString(output, viewer.outerHtml())
    }

    private fun offlineDocument(archive: ByteArray, originalSha256: String): Document = ZipInputStream(archive.inputStream()).use { zip ->
        require(zip.nextEntry?.name == "original.html") { "Missing source HTML in the inspection snapshot" }
        require(sha256(zip.readBounded()) == originalSha256) { "Inspection snapshot does not match the source HTML" }
        require(zip.nextEntry?.name == "view.html") { "Missing offline view in the inspection snapshot" }
        val snapshot = Jsoup.parse(zip.readBounded().decodeToString())
        val frame = snapshot.selectFirst("iframe[sandbox][srcdoc]")
        val source = requireNotNull(frame?.attr("srcdoc")?.takeIf(String::isNotBlank)) { "Invalid offline inspection view" }
        Jsoup.parse(source).apply {
            select("base, meta[http-equiv]").remove()
            head().prependElement("meta").attr("http-equiv", "Content-Security-Policy").attr("content", DOCUMENT_POLICY)
            outputSettings().prettyPrint(false)
        }
    }

    private fun read(asset: InspectionArchiveFile): ByteArray {
        val bytes = openAsset(asset.file).use { it.readBounded() }
        require(sha256(bytes) == asset.sha256) { "Inspection archive integrity check failed" }
        return bytes
    }

    private companion object {
        const val MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
        const val VIEWER_POLICY =
            "default-src 'none'; frame-src 'self' about:; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; " +
                "img-src 'self' data:; form-action 'none'; base-uri 'none'"
        const val DOCUMENT_POLICY =
            "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; img-src data:; " +
                "form-action 'none'; base-uri 'none'"
        const val VIEWER_STYLE =
            "html,body{margin:0;height:100%;background:white;color:#152638;font:16px system-ui,sans-serif}" +
                "iframe{display:block;border:0;width:100%;height:100%} img{display:block;max-width:100%;margin:auto}" +
                "p,a{margin:1rem} table{border-collapse:collapse;margin:1rem} th,td{border:1px solid #c9d3df;padding:.35rem .5rem}"
        val textOnlyReport: Safelist = Safelist.relaxed().removeTags("img").removeAttributes("a", "href")

        fun InputStream.readBounded(): ByteArray = readNBytes(MAX_ARCHIVE_BYTES + 1).also {
            require(it.size in 1..MAX_ARCHIVE_BYTES) { "Invalid inspection archive size" }
        }

        fun sha256(bytes: ByteArray): String = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))
    }
}
