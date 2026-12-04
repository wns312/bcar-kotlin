package jyk.bcar.asset

import io.netty.handler.codec.http.HttpHeaderNames
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.reactor.awaitSingle
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import reactor.core.publisher.Mono
import reactor.netty.http.client.HttpClient
import java.io.ByteArrayOutputStream
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetSocketAddress
import java.net.URI
import java.time.Duration
import javax.imageio.ImageIO
import javax.imageio.stream.MemoryCacheImageInputStream

/** Fetches approved images without cookies, automatic retries, or automatic redirects. */
class HttpAssetImageFetcher internal constructor(
    allowedHosts: Set<String>,
    private val canFetch: (AssetSource, URI) -> Boolean,
    private val maxBytes: Int,
    private val timeout: Duration,
    private val upgradeHttp: Boolean = false,
    private val requestDelay: Duration = Duration.ZERO,
    private val requestGate: DynamoDbAssetRequestGate? = null,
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
    ) : this(
        allowedHosts,
        canFetch,
        maxBytes,
        timeout,
        upgradeHttp,
        requestDelay,
        requestGate,
        sourceClient().let { client -> { uri -> client.get().uri(uri) } },
    )

    private val allowedHosts = allowedHosts.map(String::lowercase).toSet()

    init {
        require(this.allowedHosts.isNotEmpty() && this.allowedHosts.all { DNS_HOST.matches(it) })
        require(maxBytes > 0)
        require(timeout.toMillis() > 0)
        require(!requestDelay.isNegative)
    }

    override suspend fun fetch(source: AssetSource, baseUri: URI): FetchedAssetImage {
        require(source.type == AssetType.VEHICLE_IMAGE) { "Only vehicle images are supported" }
        val (fetchedUri, bytes) = if (requestGate == null) {
            withTimeout(timeout.toMillis()) { download(source, baseUri) }
        } else {
            download(source, baseUri)
        }
        val contentType = withContext(Dispatchers.Default) { imageContentType(bytes) }
        return FetchedAssetImage(bytes, contentType, fetchedUri.toASCIIString())
    }

    fun accepts(request: AssetImageRequest): Boolean = runCatching {
        resolve(request.baseUri, request.source.sourceUrl)
    }.isSuccess

    private suspend fun download(source: AssetSource, baseUri: URI): Pair<URI, ByteArray> {
        var uri = resolve(baseUri, source.sourceUrl)
        var redirects = 0
        while (true) {
            check(canFetch(source, uri)) { "Asset collection is not authorized" }
            delay(requestDelay.toMillis())
            requestGate?.acquire()
            val response = try {
                if (requestGate == null) request(uri) else withTimeout(timeout.toMillis()) { request(uri) }
            } catch (ex: AssetSourceHttpException) {
                requestGate?.pauseOn(ex)
                throw ex
            }
            when (response) {
                is Response.Body -> return uri to response.bytes
                is Response.Redirect -> {
                    check(redirects < MAX_REDIRECTS) { "Too many asset redirects" }
                    redirects++
                    uri = resolve(uri, response.location)
                }
            }
        }
    }

    private fun resolve(base: URI, reference: String): URI {
        val relative = URI(reference)
        val resolved = if (relative.rawAuthority == null && relative.rawPath == "" && relative.rawQuery != null) {
            // URI.resolve treats a query-only reference as a sibling path.
            URI(base.toString().substringBefore('#').substringBefore('?') + "?" + relative.rawQuery)
        } else {
            base.resolve(relative)
        }.normalize()
        val host = resolved.host?.lowercase()
        val https = resolved.scheme.equals("https", ignoreCase = true) && resolved.port in setOf(-1, 443)
        val upgradable = upgradeHttp &&
            resolved.scheme.equals("http", ignoreCase = true) &&
            resolved.port in setOf(-1, 80)
        require(
            (https || upgradable) && host in allowedHosts && resolved.rawUserInfo == null,
        ) { "Asset URL must use HTTPS on an approved host" }
        val path = resolved.rawPath.ifEmpty { "/" }
        val query = resolved.rawQuery?.let { "?$it" }.orEmpty()
        return URI("https://$host$path$query")
    }

    private suspend fun request(uri: URI): Response = get(uri)
        .response<Response> { response, content ->
            val status = response.status().code()
            val headers = response.responseHeaders()
            when {
                status in REDIRECT_STATUS -> {
                    val location = headers.get(HttpHeaderNames.LOCATION)
                    check(!location.isNullOrBlank()) { "Missing asset redirect location" }
                    Mono.just(Response.Redirect(location))
                }
                status != 200 -> Mono.error(AssetSourceHttpException(status, headers.get(HttpHeaderNames.RETRY_AFTER)))
                else -> {
                    val length = headers.get(HttpHeaderNames.CONTENT_LENGTH)?.toLong()
                    require(length == null || length in 1..maxBytes.toLong()) { "Invalid asset content length" }
                    content
                        .asByteArray()
                        .reduceWith({ ByteArrayOutputStream() }) { output, chunk ->
                            require(chunk.size <= maxBytes - output.size()) { "Asset exceeds the byte limit" }
                            output.apply { write(chunk) }
                        }.map { Response.Body(it.toByteArray()) }
                }
            }
        }.single()
        .awaitSingle()

    private sealed interface Response {
        data class Body(
            val bytes: ByteArray,
        ) : Response

        data class Redirect(
            val location: String,
        ) : Response
    }

    private companion object {
        val DNS_HOST = Regex("(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z][a-z0-9-]*")
        val REDIRECT_STATUS = setOf(301, 302, 303, 307, 308)
        const val MAX_REDIRECTS = 3
        const val MAX_PIXELS = 20_000_000L

        fun sourceClient(): HttpClient = HttpClient
            .newConnection()
            .followRedirect(false)
            .disableRetry(true)
            .resolvedAddressesSelector { _, addresses ->
                addresses.filter { (it as? InetSocketAddress)?.isPublicAddress() == true }
            }

        fun InetSocketAddress.isPublicAddress(): Boolean {
            val ip = address ?: return false
            if (ip.isAnyLocalAddress ||
                ip.isLoopbackAddress ||
                ip.isLinkLocalAddress ||
                ip.isSiteLocalAddress ||
                ip.isMulticastAddress
            ) {
                return false
            }

            val bytes = ip.address.map { it.toInt() and 0xff }
            return when (ip) {
                is Inet4Address -> bytes[0] in 1..223 &&
                    !(bytes[0] == 100 && bytes[1] in 64..127) &&
                    !(bytes[0] == 192 && bytes[1] == 0 && bytes[2] == 0) &&
                    !(bytes[0] == 198 && bytes[1] in 18..19)
                is Inet6Address -> bytes[0] in 0x20..0x3f &&
                    !(bytes[0] == 0x20 && bytes[1] == 0x02) &&
                    !(bytes[0] == 0x20 && bytes[1] == 0x01 && bytes[2] < 2)
                else -> false
            }
        }

        fun imageContentType(bytes: ByteArray): String = MemoryCacheImageInputStream(bytes.inputStream()).use { input ->
            val readers = ImageIO.getImageReaders(input)
            require(readers.hasNext()) { "Unsupported asset image" }
            val reader = readers.next()
            try {
                val contentType = when (reader.formatName.lowercase()) {
                    "jpeg" -> "image/jpeg"
                    "png" -> "image/png"
                    else -> error("Unsupported asset image format")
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
    }
}
