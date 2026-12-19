package jyk.bcar.asset

import io.netty.handler.codec.http.HttpHeaderNames
import kotlinx.coroutines.delay
import kotlinx.coroutines.reactor.awaitSingle
import kotlinx.coroutines.withTimeout
import reactor.core.publisher.Mono
import reactor.netty.http.client.HttpClient
import java.io.ByteArrayOutputStream
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetSocketAddress
import java.net.URI
import java.time.Duration

internal data class DownloadedAsset(
    val uri: URI,
    val bytes: ByteArray,
    val contentType: String?,
)

/** HTTPS downloads with bounded bodies and checked redirects. */
internal class HttpAssetDownloader(
    allowedHosts: Set<String>,
    private val maxBytes: Int,
    private val timeout: Duration,
    private val upgradeHttp: Boolean = false,
    private val requestDelay: Duration = Duration.ZERO,
    private val requestGate: DynamoDbAssetRequestGate? = null,
    private val hostRequestGates: Map<String, DynamoDbAssetRequestGate> = emptyMap(),
    private val get: (URI) -> HttpClient.ResponseReceiver<*> = sourceClient().let { client -> { uri -> client.get().uri(uri) } },
) {
    private val allowedHosts = allowedHosts.map(String::lowercase).toSet()

    init {
        require(this.allowedHosts.isNotEmpty() && this.allowedHosts.all { DNS_HOST.matches(it) })
        require(maxBytes > 0)
        require(timeout.toMillis() > 0)
        require(!requestDelay.isNegative)
    }

    suspend fun fetch(baseUri: URI, reference: String, permitted: (URI) -> Boolean): DownloadedAsset =
        if (requestGate == null && hostRequestGates.isEmpty()) {
            withTimeout(timeout.toMillis()) { download(baseUri, reference, permitted) }
        } else {
            download(baseUri, reference, permitted)
        }

    fun accepts(baseUri: URI, reference: String): Boolean = runCatching { resolve(baseUri, reference) }.isSuccess

    private suspend fun download(baseUri: URI, reference: String, permitted: (URI) -> Boolean): DownloadedAsset {
        var uri = resolve(baseUri, reference)
        var redirects = 0
        while (true) {
            check(permitted(uri)) { "Asset collection is not authorized" }
            delay(requestDelay.toMillis())
            val gate = hostRequestGates[uri.host] ?: requestGate?.forHost(uri.host)
            gate?.acquire()
            val response = try {
                if (gate == null) request(uri) else withTimeout(timeout.toMillis()) { request(uri) }
            } catch (ex: AssetSourceHttpException) {
                gate?.pauseOn(ex)
                throw ex
            }
            when (response) {
                is Response.Body -> return DownloadedAsset(uri, response.bytes, response.contentType)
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
                    require(length == null || length in 0..maxBytes.toLong()) { "Invalid asset content length" }
                    content
                        .asByteArray()
                        .reduceWith({ ByteArrayOutputStream() }) { output, chunk ->
                            require(chunk.size <= maxBytes - output.size()) { "Asset exceeds the byte limit" }
                            output.apply { write(chunk) }
                        }.map { Response.Body(it.toByteArray(), headers.get(HttpHeaderNames.CONTENT_TYPE)) }
                }
            }
        }.single()
        .awaitSingle()

    private sealed interface Response {
        data class Body(
            val bytes: ByteArray,
            val contentType: String?,
        ) : Response

        data class Redirect(
            val location: String,
        ) : Response
    }

    companion object {
        val DNS_HOST = Regex("(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z][a-z0-9-]*")
        val REDIRECT_STATUS = setOf(301, 302, 303, 307, 308)
        const val MAX_REDIRECTS = 3

        fun imageRequestClient(): (URI) -> HttpClient.ResponseReceiver<*> {
            val client = sourceClient()
            return { uri -> client.get().uri(uri) }
        }

        private fun sourceClient(): HttpClient = HttpClient
            .newConnection()
            .followRedirect(false)
            .disableRetry(true)
            .resolvedAddressesSelector { _, addresses ->
                addresses.filter { (it as? InetSocketAddress)?.isPublicAddress() == true }
            }

        private fun InetSocketAddress.isPublicAddress(): Boolean {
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
    }
}
