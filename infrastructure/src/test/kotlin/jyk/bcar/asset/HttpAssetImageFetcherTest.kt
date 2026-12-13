package jyk.bcar.asset

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Test
import reactor.netty.http.client.HttpClient
import java.awt.image.BufferedImage
import java.io.ByteArrayOutputStream
import java.net.InetSocketAddress
import java.net.URI
import java.nio.charset.Charset
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList
import javax.imageio.ImageIO
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class HttpAssetImageFetcherTest {
    private val base = URI("https://source.example/listing/detail")
    private val requests = CopyOnWriteArrayList<String>()
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply { start() }

    @AfterEach
    fun stopServer() = server.stop(0)

    @Test
    fun `normalizes relative URLs and checks each redirect before decoding the image`() = runBlocking {
        val png = ByteArrayOutputStream()
            .apply {
                ImageIO.write(BufferedImage(2, 2, BufferedImage.TYPE_INT_RGB), "png", this)
            }.toByteArray()
        respond("/img/photo") {
            when (requestURI.rawQuery) {
                "raw=%2f" -> redirect("?new=%2F")
                "new=%2F" -> {
                    responseHeaders.set("Content-Type", "application/octet-stream")
                    send(200, png)
                }
                else -> sendResponseHeaders(404, -1)
            }
        }
        val checked = mutableListOf<URI>()
        val image = fetcher { _, uri -> checked.add(uri) }.fetch(source("../img/photo?raw=%2f#thumbnail"), base)

        assertEquals(listOf("/img/photo?raw=%2f", "/img/photo?new=%2F"), requests)
        assertEquals(requests.map { "https://source.example$it" }, checked.map(URI::toString))
        assertEquals("image/png", image.contentType)
        assertEquals("https://source.example/img/photo?new=%2F", image.fetchedUrl)
        assertContentEquals(png, image.bytes)
    }

    @Test
    fun `stored HTTP images are fetched over HTTPS when the host is approved`() = runBlocking {
        val png = ByteArrayOutputStream()
            .apply { ImageIO.write(BufferedImage(1, 1, BufferedImage.TYPE_INT_RGB), "png", this) }
            .toByteArray()
        respond("/photo") { send(200, png) }
        val checked = mutableListOf<URI>()
        val fetcher = fetcher(upgradeHttp = true) { _, uri -> checked.add(uri) }

        assertFailsWith<IllegalArgumentException> { fetcher.fetch(source("http://evil.example/photo"), base) }
        val result = fetcher.fetch(source("http://source.example:80/photo"), base)

        assertEquals(listOf(URI("https://source.example/photo")), checked)
        assertEquals("https://source.example/photo", result.fetchedUrl)
        assertContentEquals(png, result.bytes)
    }

    @Test
    fun `rejects unapproved collection or document requests before any network access`() = runBlocking {
        assertFailsWith<IllegalStateException> { fetcher { _, _ -> false }.fetch(source("/photo"), base) }
        for (url in listOf("http://source.example/a", "//evil.example/a", "//user@source.example/a", "//source.example:8443/a")) {
            assertFailsWith<IllegalArgumentException> { fetcher().fetch(source(url), base) }
        }
        assertFailsWith<IllegalArgumentException> {
            fetcher().fetch(source("/report").copy(type = AssetType.PERFORMANCE_REPORT), base)
        }
        assertTrue(requests.isEmpty())
    }

    @Test
    fun `stops at a redirect whose destination has no permission`() = runBlocking {
        respond("/photo") { redirect("/another") }
        assertFailsWith<IllegalStateException> {
            fetcher { _, uri -> uri.path == "/photo" }.fetch(source("/photo"), base)
        }
        assertEquals(listOf("/photo"), requests)
    }

    @Test
    fun `rejects redirects to an unapproved host`() = runBlocking {
        respond("/photo") { redirect("https://evil.example/elsewhere") }
        assertFailsWith<IllegalArgumentException> { fetcher().fetch(source("/photo"), base) }
        assertEquals(listOf("/photo"), requests)
    }

    @Test
    fun `surfaces throttling and denial without retries`() = runBlocking {
        for (status in listOf(403, 429)) {
            respond("/$status") {
                responseHeaders.set("Retry-After", "60")
                sendResponseHeaders(status, -1)
            }
            val failure = assertFailsWith<AssetSourceHttpException> { fetcher().fetch(source("/$status"), base) }
            assertEquals(status, failure.status)
            assertEquals("60", failure.retryAfter)
        }
        assertEquals(listOf("/403", "/429"), requests)
    }

    @Test
    fun `classifies zero-length image responses before decoding`() = runBlocking {
        respond("/empty") { sendResponseHeaders(200, -1) }
        respond("/empty-chunked") {
            sendResponseHeaders(200, 0)
            responseBody.close()
        }
        for (path in listOf("/empty", "/empty-chunked")) {
            assertFailsWith<AssetSourceEmptyBodyException> { fetcher().fetch(source(path), base) }
        }
        assertEquals(listOf("/empty", "/empty-chunked"), requests)
    }

    @Test
    fun `classifies an IIS 404 page returned as a successful JPEG as a missing photo`() = runBlocking {
        respond("/missing") {
            responseHeaders.set("Content-Type", "image/jpeg")
            val html =
                """
                <!DOCTYPE html>
                <html><head><title>404 - 파일 또는 디렉터리를 찾을 수 없습니다.</title></head>
                <body><h2>404 - 파일 또는 디렉터리를 찾을 수 없습니다.</h2></body></html>
                """.trimIndent()
            send(200, html.toByteArray(Charset.forName("EUC-KR")))
        }
        val failure = assertFailsWith<AssetSourceHttpException> { fetcher().fetch(source("/missing"), base) }
        assertEquals(404, failure.status)
    }

    @Test
    fun `skips the exact no-image marker only at the approved Carmodoo photo host`() = runBlocking {
        respond("/marker") { send(200, "image\n".encodeToByteArray()) }
        respond("/other") { send(200, "image pending\n".encodeToByteArray()) }
        val carmodoo = URI("https://image.carmodoo.com/")
        val fetcher = fetcher(allowedHosts = setOf("image.carmodoo.com", "source.example"))
        assertEquals(404, assertFailsWith<AssetSourceHttpException> { fetcher.fetch(source("/marker"), carmodoo) }.status)
        assertFailsWith<IllegalArgumentException> { fetcher.fetch(source("/marker"), base) }
        assertFailsWith<IllegalArgumentException> { fetcher.fetch(source("/other"), carmodoo) }
    }

    @Test
    fun `distinguishes HTML placeholders at Carmodoo photo URLs from access errors`() = runBlocking {
        respond("/placeholder") {
            responseHeaders.set("Content-Type", "image/jpeg")
            send(200, "\uFEFF<!doctype html><html><body>사진을 표시할 수 없습니다</body></html>".encodeToByteArray())
        }
        respond("/restricted") {
            responseHeaders.set("Content-Type", "image/jpeg")
            send(200, "<html><title>Access denied</title></html>".encodeToByteArray())
        }
        val carmodoo = URI("https://image.carmodoo.com/")
        val fetcher = fetcher(allowedHosts = setOf("image.carmodoo.com"))
        assertFailsWith<AssetSourceNonPhotoPageException> { fetcher.fetch(source("/placeholder"), carmodoo) }
        val error = assertFailsWith<IllegalArgumentException> { fetcher.fetch(source("/restricted"), carmodoo) }
        assertTrue(error !is AssetSourceNonPhotoPageException)
    }

    @Test
    fun `rejects non-image content and enforces byte limits with or without content length`() = runBlocking {
        respond("/html") {
            responseHeaders.set("Content-Type", "image/jpeg")
            send(200, "<html><title>404 - temporary title</title><h2>Access denied</h2></html>".encodeToByteArray())
        }
        respond("/declared") { send(200, ByteArray(128)) }
        respond("/chunked") {
            sendResponseHeaders(200, 0)
            responseBody.use { it.write(ByteArray(128)) }
        }
        assertFailsWith<IllegalArgumentException> { fetcher().fetch(source("/html"), base) }
        for (path in listOf("/declared", "/chunked")) {
            assertFailsWith<IllegalArgumentException> { fetcher(maxBytes = 64).fetch(source(path), base) }
        }
    }

    private fun fetcher(
        maxBytes: Int = 1024,
        upgradeHttp: Boolean = false,
        allowedHosts: Set<String> = setOf("source.example"),
        canFetch: (AssetSource, URI) -> Boolean = { _, _ -> true },
    ): HttpAssetImageFetcher {
        val client = HttpClient.newConnection().followRedirect(false).disableRetry(true)
        return HttpAssetImageFetcher(allowedHosts, canFetch, maxBytes, Duration.ofSeconds(5), upgradeHttp) { uri ->
            val target = "http://127.0.0.1:${server.address.port}${uri.rawPath}"
            val query = uri.rawQuery?.let { "?$it" }.orEmpty()
            client.get().uri(URI(target + query))
        }
    }

    private fun source(url: String) = AssetSource("listing", url, AssetType.VEHICLE_IMAGE, 0)

    private fun respond(path: String, handler: HttpExchange.() -> Unit) {
        server.createContext(path) { exchange ->
            exchange.use {
                requests.add(it.requestURI.toString())
                handler(it)
            }
        }
    }

    private fun HttpExchange.redirect(location: String) {
        responseHeaders.set("Location", location)
        sendResponseHeaders(302, -1)
    }

    private fun HttpExchange.send(status: Int, bytes: ByteArray) {
        sendResponseHeaders(status, bytes.size.toLong())
        responseBody.use { it.write(bytes) }
    }
}
