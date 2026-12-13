package jyk.bcar.asset

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import org.jsoup.Jsoup
import org.jsoup.nodes.DataNode
import org.jsoup.nodes.Document
import org.jsoup.nodes.Element
import java.io.ByteArrayOutputStream
import java.net.URI
import java.nio.charset.Charset
import java.time.Duration
import java.time.LocalDateTime
import java.util.Base64
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

data class CollectedInspectionReport(
    val original: AssetReference,
    val snapshot: AssetReference? = null,
)

class InspectionSnapshotException(
    val archivedOriginal: AssetReference,
    cause: Exception,
) : IllegalStateException("Inspection report original saved; offline snapshot failed", cause) {
    val reason: String
        get() = when (val failure = cause) {
            is AssetSourceHttpException -> "source HTTP ${failure.status}"
            is SnapshotResourceException -> failure.reason
            else -> failure?.javaClass?.simpleName ?: "unknown"
        }
}

private class SnapshotResourceException(
    val reason: String,
) : IllegalArgumentException(reason)

/** Archives the file from the provider's print link and, for HTML, its original dependencies. */
class InspectionReportArchive internal constructor(
    private val download: suspend (URI, String, (URI) -> Boolean) -> DownloadedAsset,
    private val archive: ArchiveAsset,
    private val downloadConcurrency: Int = 1,
) {
    constructor(
        archive: ArchiveAsset,
        requestGate: DynamoDbAssetRequestGate?,
        requestDelay: Duration = Duration.ZERO,
        downloadConcurrency: Int = 1,
    ) : this(
        HttpAssetDownloader(
            setOf(PROVIDER_HOST),
            MAX_FILE_BYTES,
            Duration.ofSeconds(15),
            requestGate = requestGate,
            requestDelay = requestDelay,
        )::fetch,
        archive,
        downloadConcurrency,
    )

    suspend fun collect(source: AssetSource): CollectedInspectionReport {
        require(accepts(source)) { "Unsupported inspection report source" }
        val original = download(PROVIDER, source.sourceUrl, ::isPrintPage)
        val mediaType = original.mediaType()
        return when (mediaType) {
            "text/html", "application/xhtml+xml" -> archiveHtml(source, original, mediaType)
            "application/pdf" -> {
                require(original.bytes.decodeToString(endIndex = minOf(8, original.bytes.size)).startsWith("%PDF-")) {
                    "Expected a PDF inspection report"
                }
                CollectedInspectionReport(archive.execute(source, original.bytes, mediaType, original.uri.toASCIIString()))
            }
            "image/jpeg", "image/png" -> {
                withContext(Dispatchers.Default) { require(assetImageContentType(original.bytes) == mediaType) }
                CollectedInspectionReport(archive.execute(source, original.bytes, mediaType, original.uri.toASCIIString()))
            }
            else -> throw IllegalArgumentException("Unsupported inspection report file type")
        }
    }

    private suspend fun archiveHtml(source: AssetSource, original: DownloadedAsset, mediaType: String): CollectedInspectionReport {
        val document = validatedDocument(source, original, original.charset().name())
        val reference = archive.execute(source, original.bytes, mediaType, original.uri.toASCIIString())
        return archiveSnapshot(reference, original, document)
    }

    suspend fun rebuildSnapshot(reference: AssetReference, bytes: ByteArray): CollectedInspectionReport {
        require(accepts(reference.source) && reference.asset.contentType in HTML_TYPES)
        require(bytes.size.toLong() == reference.asset.sizeBytes && sha256Hex(bytes) == reference.asset.sha256)
        val uri = URI.create(reference.fetchedUrl ?: reference.source.sourceUrl)
        require(isPrintPage(uri)) { "Invalid archived inspection print URL" }
        val original = DownloadedAsset(uri, bytes, reference.asset.contentType)
        // Historic references retain MIME without the HTTP charset. Jsoup can detect BOMs and HTML charset metadata.
        val document = validatedDocument(reference.source, original, charset = null)
        return archiveSnapshot(reference, original, document)
    }

    private fun validatedDocument(source: AssetSource, original: DownloadedAsset, charset: String?): Document {
        val document = Jsoup.parse(original.bytes.inputStream(), charset, original.uri.toASCIIString())
        val plate = document.select("th").firstOrNull { REGISTRATION_FIELD.matches(it.text().compact()) }?.nextElementSibling()
        require(
            document.text().compact().contains("별지제82호") &&
                plate?.tagName() == "td" &&
                plate.text().compact() == source.carNumber?.compact(),
        ) { "Inspection report form or vehicle does not match" }

        return document
    }

    private suspend fun archiveSnapshot(
        originalReference: AssetReference,
        original: DownloadedAsset,
        document: Document,
    ): CollectedInspectionReport {
        val snapshot = try {
            archive.execute(
                originalReference.source.copy(type = AssetType.PERFORMANCE_REPORT_SNAPSHOT),
                packageHtml(original, document),
                "application/zip",
                original.uri.toASCIIString(),
            )
        } catch (ex: CancellationException) {
            throw ex
        } catch (ex: Exception) {
            throw InspectionSnapshotException(originalReference, ex)
        }
        return CollectedInspectionReport(originalReference, snapshot)
    }

    private suspend fun packageHtml(original: DownloadedAsset, document: Document): ByteArray {
        val snapshot = ReportSnapshot()
        for (style in document.select("style")) {
            val css = snapshot.inlineCss(original.uri, style.data())
            style.empty().appendChild(DataNode(css))
        }
        // Empty image attributes are placeholders on the print page, so there is no attachment to fetch.
        document.select("img[src]").filter { it.attr("src").isBlank() }.forEach { it.removeAttr("src") }
        val elements = document.select("script[src], link[rel=stylesheet][href], img[src]")
        if (downloadConcurrency > 1) {
            snapshot.prefetch(
                elements.map { element ->
                    when (element.tagName()) {
                        "img" -> ResourceRequest(original.uri, element.attr("src"), ReportResource.IMAGE)
                        "script" -> ResourceRequest(original.uri, element.attr("src"), ReportResource.SCRIPT)
                        else -> ResourceRequest(original.uri, element.attr("href"), ReportResource.STYLE)
                    }
                },
            )
        }
        for (element in elements) {
            when (element.tagName()) {
                "img" ->
                    element
                        .attr("src", snapshot.fetch(original.uri, element.attr("src"), ReportResource.IMAGE).dataUrl())
                        .removeAttr("srcset")
                "script" -> element.attr("src", snapshot.fetch(original.uri, element.attr("src"), ReportResource.SCRIPT).dataUrl())
                "link" -> {
                    val stylesheet = snapshot.fetch(original.uri, element.attr("href"), ReportResource.STYLE)
                    val css = snapshot.inlineCss(stylesheet.uri, stylesheet.bytes.toString(stylesheet.charset()))
                    element.replaceWith(Element("style").appendChild(DataNode(css)))
                }
            }
        }
        document.select("base, meta[http-equiv], iframe, object, embed, link, form, source").remove()
        document.select("[srcset]").removeAttr("srcset")
        for (element in document.allElements) {
            for (attribute in element.attributes().asList()) {
                if (attribute.key.startsWith("on", ignoreCase = true)) element.removeAttr(attribute.key)
            }
        }
        document.select("a[href]").removeAttr("href")
        val icons = snapshot.inlineIcons()
        if (icons.isNotEmpty()) document.head().prependElement("script").appendChild(DataNode(icons))
        document
            .head()
            .prependElement("meta")
            .attr("http-equiv", "Content-Security-Policy")
            .attr("content", OFFLINE_POLICY)
        document.outputSettings().prettyPrint(false).charset(Charsets.UTF_8)
        document.charset(Charsets.UTF_8)

        val view = Document.createShell("")
        view.title("성능·상태점검기록부 열람본")
        view.body().appendElement("p").text("발급 페이지에서 보관한 열람본입니다.")
        view
            .body()
            .appendElement("iframe")
            .attr("title", "성능·상태점검기록부")
            .attr("sandbox", "allow-scripts")
            .attr("style", "display:block;width:100%;height:95vh;border:0")
            .attr("srcdoc", document.outerHtml())
        view.charset(Charsets.UTF_8)
        view.outputSettings().prettyPrint(false)
        return snapshot.bundle(original, view.outerHtml())
    }

    private inner class ReportSnapshot {
        private val resources = linkedMapOf<URI, DownloadedAsset>()
        private val prefetched = mutableMapOf<URI, DownloadedAsset>()
        private var totalBytes = 0

        suspend fun prefetch(requests: List<ResourceRequest>) {
            val pending = requests.distinctBy(ResourceRequest::uri).filter { it.uri !in resources && it.uri !in prefetched }
            if (resources.size + prefetched.size + pending.size > MAX_RESOURCES) throw SnapshotResourceException("resource_count_limit")
            for (group in pending.chunked(downloadConcurrency)) {
                val downloaded = coroutineScope {
                    group
                        .map { request ->
                            async {
                                val asset = download(request.base, request.uri.toASCIIString(), request.kind::permits)
                                request.kind.validate(asset)
                                request.uri to asset
                            }
                        }.awaitAll()
                }
                for ((uri, asset) in downloaded) {
                    totalBytes += asset.bytes.size
                    if (totalBytes > MAX_RESOURCE_BYTES) throw SnapshotResourceException("resource_bytes_limit")
                    prefetched[uri] = asset
                }
            }
        }

        suspend fun fetch(base: URI, reference: String, kind: ReportResource): DownloadedAsset {
            val request = ResourceRequest(base, reference, kind)
            val uri = request.uri
            return resources.getOrPut(uri) {
                if (uri !in prefetched) prefetch(listOf(request))
                checkNotNull(prefetched.remove(uri))
            }
        }

        suspend fun inlineCss(base: URI, css: String): String {
            if (CSS_IMPORT.containsMatchIn(css)) throw SnapshotResourceException("unsupported_css_import")
            val images = CSS_IMAGE
                .findAll(css)
                .map { match ->
                    val reference = match.groupValues[1]
                        .trim()
                        .removeSurrounding("\"")
                        .removeSurrounding("'")
                    match.range to ResourceRequest(base, reference, ReportResource.IMAGE)
                }.toList()
            if (downloadConcurrency > 1) prefetch(images.map { it.second })
            return buildString {
                var cursor = 0
                for ((position, request) in images) {
                    append(css, cursor, position.first)
                    append("url(\"")
                    append(fetch(base, request.reference, request.kind).dataUrl())
                    append("\")")
                    cursor = position.last + 1
                }
                append(css, cursor, css.length)
            }.replace("<", "\\3c ")
        }

        fun inlineIcons(): String {
            // The print page adds accident marks with its original scripts after HTML parsing.
            val icons = resources.filterKeys { REPORT_ICON.matches(it.path) }
            if (icons.isEmpty()) return ""
            val entries = icons.entries.joinToString(",") { (uri, image) -> "'${uri.path}':'${image.dataUrl()}'" }
            return """
                (() => {
                  const icons = {$entries};
                  function updateIcon(image) {
                    const embedded = icons[image.getAttribute('src')];
                    if (typeof embedded === 'string') image.setAttribute('src', embedded);
                  }
                  new MutationObserver(records => {
                    for (const record of records) {
                      if (record.type === 'attributes' && record.target.tagName === 'IMG') updateIcon(record.target);
                      for (const node of record.addedNodes) {
                        if (node.nodeType !== Node.ELEMENT_NODE) continue;
                        if (node.tagName === 'IMG') updateIcon(node);
                        node.querySelectorAll('img[src]').forEach(updateIcon);
                      }
                    }
                  }).observe(document.documentElement, {subtree: true, childList: true, attributes: true, attributeFilter: ['src']});
                })();
                """.trimIndent()
        }

        fun bundle(original: DownloadedAsset, view: String): ByteArray {
            val buffer = ByteArrayOutputStream()
            ZipOutputStream(buffer).use { zip ->
                zip.writeEntry("original.html", original.bytes)
                zip.writeEntry("view.html", view.encodeToByteArray())
                val manifest = buildString {
                    append(sha256Hex(original.bytes)).append("  original.html\n")
                    resources.values.forEachIndexed { index, file ->
                        val name = "source-assets/${index + 1}.${file.uri.path.substringAfterLast('.')}"
                        zip.writeEntry(name, file.bytes)
                        append(sha256Hex(file.bytes)).append("  ").append(name).append('\n')
                    }
                }
                zip.writeEntry("SHA256SUMS", manifest.encodeToByteArray())
            }
            return buffer.toByteArray()
        }
    }

    private data class ResourceRequest(
        val base: URI,
        val reference: String,
        val kind: ReportResource,
    ) {
        val uri: URI = try {
            base.resolve(reference.trim().replace(" ", "%20")).normalize()
        } catch (_: IllegalArgumentException) {
            throw SnapshotResourceException("invalid_resource_url")
        }

        init {
            if (!kind.permits(uri)) throw SnapshotResourceException("unsupported_resource_url")
        }
    }

    private enum class ReportResource {
        IMAGE,
        SCRIPT,
        STYLE,
        ;

        fun permits(uri: URI): Boolean {
            if (!isProvider(uri) || uri.path.split('/').any { it == "." || it == ".." }) return false
            return when (this) {
                IMAGE -> {
                    val extension = uri.path.substringAfterLast('.').lowercase()
                    val attachment = uri.path.startsWith("/data/__check/")
                    (uri.path.startsWith("/images/") || attachment) &&
                        (extension in setOf("png", "jpg", "jpeg") || attachment && extension == "gif")
                }
                SCRIPT -> uri.path.startsWith("/js/") && uri.path.endsWith(".js")
                STYLE -> uri.path.startsWith("/css/") && uri.path.endsWith(".css")
            }
        }

        suspend fun validate(asset: DownloadedAsset) {
            if (asset.bytes.isEmpty()) throw SnapshotResourceException("empty_resource")
            val type = asset.mediaType()
            val valid = when (this) {
                IMAGE -> withContext(Dispatchers.Default) {
                    val gif = asset.uri.path.startsWith("/data/__check/") && asset.uri.path.endsWith(".gif", ignoreCase = true)
                    (type in setOf("image/jpeg", "image/png") || gif && type == "image/gif") &&
                        assetImageContentType(asset.bytes, allowGif = gif) == type
                }
                SCRIPT -> type in setOf("text/javascript", "application/javascript", "application/x-javascript")
                STYLE -> type == "text/css"
            }
            if (!valid) throw SnapshotResourceException("invalid_resource_type")
        }
    }

    companion object {
        private const val PROVIDER_HOST = "ck.carmodoo.com"
        private val PROVIDER = URI("https://$PROVIDER_HOST")
        private val HTML_TYPES = setOf("text/html", "application/xhtml+xml")
        private const val MAX_FILE_BYTES = 5 * 1024 * 1024
        private const val MAX_RESOURCE_BYTES = 16 * 1024 * 1024
        private const val MAX_RESOURCES = 40
        private val CSS_IMPORT = Regex("@import\\b", RegexOption.IGNORE_CASE)
        private val CSS_IMAGE = Regex("url\\(([^)]*)\\)", RegexOption.IGNORE_CASE)
        private val REPORT_ICON = Regex("/images/check/icon_[a-z]\\.png")
        private val REGISTRATION_FIELD = Regex("[①-⑳]?자동차등록번호")
        private val CHARSET = Regex("charset\\s*=\\s*[\"']?([A-Za-z0-9_-]+)", RegexOption.IGNORE_CASE)
        private const val OFFLINE_POLICY =
            "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; " +
                "img-src data:; form-action 'none'; base-uri 'none'"

        fun accepts(source: AssetSource): Boolean = source.type == AssetType.PERFORMANCE_REPORT && canRetain(source)

        fun canRetain(source: AssetSource): Boolean = source.type in REPORT_TYPES &&
            !source.carNumber.isNullOrBlank() &&
            runCatching { isPrintPage(URI(source.sourceUrl)) }.getOrDefault(false)

        private val REPORT_TYPES = setOf(AssetType.PERFORMANCE_REPORT, AssetType.PERFORMANCE_REPORT_SNAPSHOT)

        private fun isProvider(uri: URI): Boolean = uri.scheme == "https" &&
            uri.host.equals(PROVIDER_HOST, ignoreCase = true) &&
            uri.port in setOf(-1, 443) &&
            uri.rawUserInfo == null

        private fun isPrintPage(uri: URI): Boolean = isProvider(uri) &&
            uri.rawPath == "/carCheck/carmodooPrint.do" &&
            !uri.rawQuery.isNullOrBlank()

        private fun String.compact(): String = filterNot(Char::isWhitespace)

        private fun DownloadedAsset.mediaType(): String? = contentType?.substringBefore(';')?.trim()?.lowercase()

        private fun DownloadedAsset.charset(): Charset =
            CHARSET
                .find(contentType.orEmpty())
                ?.groupValues
                ?.get(1)
                ?.let(Charset::forName) ?: Charsets.UTF_8

        private fun DownloadedAsset.dataUrl(): String {
            val charset = if (mediaType()?.contains("javascript") == true) ";charset=${charset().name()}" else ""
            return "data:${mediaType()}$charset;base64,${Base64.getEncoder().encodeToString(bytes)}"
        }

        private fun ZipOutputStream.writeEntry(name: String, content: ByteArray) {
            putNextEntry(ZipEntry(name).apply { setTimeLocal(LocalDateTime.of(1980, 1, 1, 0, 0)) })
            write(content)
            closeEntry()
        }
    }
}
