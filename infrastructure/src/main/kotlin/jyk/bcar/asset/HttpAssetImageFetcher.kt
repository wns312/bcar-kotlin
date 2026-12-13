package jyk.bcar.asset

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import reactor.netty.http.client.HttpClient
import java.net.URI
import java.time.Duration
import javax.imageio.ImageIO
import javax.imageio.stream.MemoryCacheImageInputStream

/** Fetches approved images without cookies, automatic retries, or automatic redirects. */
class HttpAssetImageFetcher internal constructor(
    allowedHosts: Set<String>,
    private val canFetch: (AssetSource, URI) -> Boolean,
    maxBytes: Int,
    timeout: Duration,
    upgradeHttp: Boolean = false,
    requestDelay: Duration = Duration.ZERO,
    requestGate: DynamoDbAssetRequestGate? = null,
    hostRequestGates: Map<String, DynamoDbAssetRequestGate> = emptyMap(),
    private val get: (URI) -> HttpClient.ResponseReceiver<*>,
) : AssetImageFetcher {
    constructor(
        allowedHosts: Set<String>,
        canFetch: (AssetSource, URI) -> Boolean,
        maxBytes: Int = 10 * 1024 * 1024,
        timeout: Duration = Duration.ofSeconds(20),
        upgradeHttp: Boolean = false,
        requestDelay: Duration = Duration.ZERO,
        requestGate: DynamoDbAssetRequestGate? = null,
        hostRequestGates: Map<String, DynamoDbAssetRequestGate> = emptyMap(),
    ) : this(
        allowedHosts,
        canFetch,
        maxBytes,
        timeout,
        upgradeHttp,
        requestDelay,
        requestGate,
        hostRequestGates,
        HttpAssetDownloader.imageRequestClient(),
    )

    private val downloader = HttpAssetDownloader(
        allowedHosts,
        maxBytes,
        timeout,
        upgradeHttp,
        requestDelay,
        requestGate,
        hostRequestGates,
        get,
    )

    override suspend fun fetch(source: AssetSource, baseUri: URI): FetchedAssetImage {
        require(source.type == AssetType.VEHICLE_IMAGE) { "Only vehicle images are supported" }
        val downloaded = downloader.fetch(baseUri, source.sourceUrl) { canFetch(source, it) }
        if (downloaded.bytes.isEmpty()) throw AssetSourceEmptyBodyException()
        val carmodooHost = downloaded.uri.host == "image.carmodoo.com"
        if (isMissingPhotoPage(downloaded.bytes) || carmodooHost && downloaded.bytes.contentEquals(MISSING_PHOTO_MARKER)) {
            throw AssetSourceHttpException(404, null)
        }
        val contentType = try {
            withContext(Dispatchers.Default) { assetImageContentType(downloaded.bytes) }
        } catch (error: IllegalArgumentException) {
            if (carmodooHost && (isNonPhotoPage(downloaded.bytes) || isPhotoErrorFragment(downloaded.bytes))) {
                throw AssetSourceNonPhotoPageException()
            }
            throw error
        }
        return FetchedAssetImage(downloaded.bytes, contentType, downloaded.uri.toASCIIString())
    }

    fun accepts(request: AssetImageRequest): Boolean = downloader.accepts(request.baseUri, request.source.sourceUrl)
}

// The photo host also responds with this literal text when the image is unavailable.
private val MISSING_PHOTO_MARKER = "image\n".encodeToByteArray()

// The photo host returns this fixed 89-byte error fragment as an image on some missing slots.
private const val PHOTO_ERROR_FRAGMENT_HASH = "e049859d632e7a49c67128ccf24cd937c6b4d0bba67b2c22ce7f43ec24e04626"

private val MISSING_PHOTO_TITLE = Regex("<title>\\s*404\\s*-", RegexOption.IGNORE_CASE)
private val MISSING_PHOTO_HEADING = Regex("<h2>\\s*404\\s*-", RegexOption.IGNORE_CASE)
private val HTML_DOCUMENT_START = Regex("^(?:<!doctype\\s+html|<html|<head|<body|<meta|<title|<script)\\b", RegexOption.IGNORE_CASE)
private val HTML_ACCESS_ERROR = Regex(
    "access denied|forbidden|captcha|just a moment|login|sign in|\\b(?:403|429)\\b|로그인|접근이 차단|요청이 차단",
    RegexOption.IGNORE_CASE,
)

private fun isNonPhotoPage(bytes: ByteArray): Boolean {
    val prefix = bytes.decodeToString(endIndex = minOf(bytes.size, 4096)).removePrefix("\uFEFF").trimStart()
    return HTML_DOCUMENT_START.containsMatchIn(prefix) && !HTML_ACCESS_ERROR.containsMatchIn(prefix)
}

private fun isPhotoErrorFragment(bytes: ByteArray): Boolean = bytes.size == 89 && sha256Hex(bytes) == PHOTO_ERROR_FRAGMENT_HASH

private fun isMissingPhotoPage(bytes: ByteArray): Boolean {
    // The photo host can serve an IIS missing-file page with an HTTP 200 and an image MIME type.
    if (bytes.size > 4_096) return false
    val body = bytes.toString(Charsets.ISO_8859_1)
    return body.contains("<html", ignoreCase = true) &&
        MISSING_PHOTO_TITLE.containsMatchIn(body) &&
        MISSING_PHOTO_HEADING.containsMatchIn(body)
}

private const val MAX_PIXELS = 20_000_000L

internal fun assetImageContentType(
    bytes: ByteArray,
    allowGif: Boolean = false,
): String = MemoryCacheImageInputStream(bytes.inputStream()).use { input ->
    val readers = ImageIO.getImageReaders(input)
    require(readers.hasNext()) { "Unsupported asset image" }
    val reader = readers.next()
    try {
        val contentType = when (reader.formatName.lowercase()) {
            "jpeg" -> "image/jpeg"
            "png" -> "image/png"
            "gif" -> if (allowGif) "image/gif" else throw IllegalArgumentException("Unsupported asset image format")
            else -> throw IllegalArgumentException("Unsupported asset image format")
        }
        reader.setInput(input, true, true)
        val pixels = reader.getWidth(0).toLong() * reader.getHeight(0)
        require(pixels in 1..MAX_PIXELS) { "Asset image exceeds the pixel limit" }
        var warning = false
        reader.addIIOReadWarningListener { _, _ -> warning = true }
        reader.read(0)
        require(!warning) { "Malformed asset image" }
        contentType
    } finally {
        reader.dispose()
    }
}
