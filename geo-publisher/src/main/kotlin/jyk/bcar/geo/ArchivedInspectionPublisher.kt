package jyk.bcar.geo

import org.jsoup.Jsoup
import org.jsoup.nodes.DataNode
import org.jsoup.nodes.Document
import org.jsoup.nodes.Element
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
    fun reuse(id: String): String {
        val detail = openAsset("preview-$id.html").use { it.readBounded() }
        return InspectionBody.fromPreview(detail.decodeToString(), id)
    }

    fun write(archive: InspectionArchiveInput, output: Path): String {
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

        var body = ""
        when (archive.original.contentType) {
            "text/html", "application/xhtml+xml" -> {
                val source = archive.snapshot?.let { offlineDocument(read(it), archive.original.sha256) }
                    ?: Jsoup.parse(original.inputStream(), null, "")
                val media = Element("section")
                if (archive.snapshot == null) {
                    source
                        .body()
                        .prependElement("p")
                        .text("보관된 기록부에서 추출한 내용입니다. 일부 사진과 점검 표시는 이 화면에 표시되지 않을 수 있습니다.")
                }
                body = InspectionBody.fromArchive(source, media.takeIf { archive.snapshot != null })
                viewer.body().appendElement("article").html(body)
                viewer.body().appendChild(media)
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

        viewer.outputSettings().prettyPrint(false)
        Files.writeString(output, viewer.outerHtml())
        return body
    }

    private fun offlineDocument(archive: ByteArray, originalSha256: String): Document = ZipInputStream(archive.inputStream()).use { zip ->
        require(zip.nextEntry?.name == "original.html") { "Missing source HTML in the inspection snapshot" }
        require(sha256(zip.readBounded()) == originalSha256) { "Inspection snapshot does not match the source HTML" }
        require(zip.nextEntry?.name == "view.html") { "Missing offline view in the inspection snapshot" }
        val snapshot = Jsoup.parse(zip.readBounded().decodeToString())
        val frame = snapshot.selectFirst("iframe[sandbox][srcdoc]")
        val source = requireNotNull(frame?.attr("srcdoc")?.takeIf(String::isNotBlank)) { "Invalid offline inspection view" }
        Jsoup.parse(source)
    }

    private fun read(asset: InspectionArchiveFile): ByteArray {
        val bytes = openAsset(asset.file).use { it.readBounded() }
        require(sha256(bytes) == asset.sha256) { "Inspection archive integrity check failed" }
        return bytes
    }

    private companion object {
        const val MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
        const val VIEWER_POLICY =
            "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'none'; base-uri 'none'"
        const val VIEWER_STYLE =
            "body{max-width:900px;margin:auto;padding:1rem;color:#152638;font:15px/1.5 system-ui,sans-serif}" +
                "table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{border:1px solid #c9d3df;padding:.35rem}" +
                "article{overflow:auto}th{background:#eff4f9}mark{background:#e0f5f4}img{display:block;max-width:100%;margin:auto}" +
                "figure{margin:1rem auto;max-width:580px;position:relative}figure b{position:absolute;color:#b52c14;background:white}"

        fun InputStream.readBounded(): ByteArray = readNBytes(MAX_ARCHIVE_BYTES + 1).also {
            require(it.size in 1..MAX_ARCHIVE_BYTES) { "Invalid inspection archive size" }
        }

        fun sha256(bytes: ByteArray): String = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))
    }
}
