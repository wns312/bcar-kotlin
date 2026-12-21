package jyk.bcar.automation.job.act.draft

import jyk.bcar.automation.job.act.sources.CarType
import jyk.bcar.automation.job.act.sources.draft.CollectCarListRequest
import jyk.bcar.automation.job.act.sources.draft.CollectDraftCarList
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.springframework.core.io.buffer.DataBuffer
import org.springframework.core.io.buffer.DefaultDataBufferFactory
import org.springframework.http.HttpHeaders
import org.springframework.http.HttpMethod
import org.springframework.http.HttpStatus
import org.springframework.web.reactive.function.client.ClientRequest
import org.springframework.web.reactive.function.client.ClientResponse
import org.springframework.web.reactive.function.client.WebClient
import org.springframework.web.reactive.function.client.WebClientRequestException
import reactor.core.publisher.Flux
import reactor.core.publisher.Mono
import java.io.IOException
import java.nio.charset.Charset
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertFailsWith

class CollectDraftCarListTest {
    @Test
    fun fetchEveryPageAndMergeResults() = runTest {
        val requests = ConcurrentLinkedQueue<ClientRequest>()
        val webClient = WebClient
            .builder()
            .exchangeFunction { request ->
                requests.add(request)

                val response = ClientResponse
                    .create(HttpStatus.OK)
                    .header(HttpHeaders.CONTENT_TYPE, "text/html; charset=EUC-KR")
                    .body(
                        Flux.just(
                            DefaultDataBufferFactory.sharedInstance.wrap(
                                singleRowHtml().toByteArray(Charsets.UTF_8),
                            ),
                        ),
                    ).build()

                Mono.just(response)
            }.build()

        val sut = CollectDraftCarList(
            webClient = webClient,
            cookieHeader = "SESSION=unit-test",
        )
        val parsed = sut.doAct(
            CollectCarListRequest(
                carType = CarType.BUS,
                minPrice = 1000,
                maxPrice = 5000,
                pageRange = 1..3,
            ),
        )

        assertEquals(3, parsed.size)
        assertTrue(parsed.all { it.carNumber == "11가1111" })
        assertEquals(3, requests.size)

        val requestedUrls = requests.map { it.url().toString() }
        (1..3).forEach { page ->
            assertTrue(
                requestedUrls.any { url ->
                    url.contains("/mypage/_inc_carList.html?searchChecker=1&listView=y&pageSize=100") &&
                        url.contains("&c_price1=1000") &&
                        url.contains("&c_price2=5000") &&
                        url.contains("&c_cho=4&page=$page")
                },
            )
        }

        requests.forEach { request ->
            assertEquals("SESSION=unit-test", request.headers().getFirst("Cookie"))
            val referer = request.headers().getFirst("Referer")
            assertNotNull(referer)
            assertTrue(referer!!.contains("/mypage/mycar.html?searchChecker=1&listView=y&pageSize=100"))
            assertTrue(referer.contains("&c_cho=4"))
        }
    }

    @Test
    fun retryPageAfterConnectionFailure() = runTest {
        val attempts = AtomicInteger()
        val webClient = WebClient
            .builder()
            .exchangeFunction { request ->
                if (attempts.incrementAndGet() == 1) {
                    Mono.error(WebClientRequestException(IOException("Connection reset"), HttpMethod.GET, request.url(), HttpHeaders.EMPTY))
                } else {
                    Mono.just(
                        ClientResponse
                            .create(HttpStatus.OK)
                            .header(HttpHeaders.CONTENT_TYPE, "text/html; charset=UTF-8")
                            .body(
                                Flux.just(
                                    DefaultDataBufferFactory.sharedInstance.wrap(singleRowHtml().toByteArray(Charset.forName("EUC-KR"))),
                                ),
                            ).build(),
                    )
                }
            }.build()

        val parsed = CollectDraftCarList(webClient, "SESSION=unit-test").doAct(
            CollectCarListRequest(carType = CarType.BUS, minPrice = 1000, maxPrice = 5000, pageRange = 1..1),
        )

        assertEquals(1, parsed.size)
        assertEquals("11가1111", parsed.single().carNumber)
        assertEquals(2, attempts.get())
    }

    @Test
    fun detectsKoreanEncodingsAndRejectsCorruptionEvenAfterHtmlUnescape() = runTest {
        suspend fun collect(bytes: ByteArray): String {
            val client = WebClient
                .builder()
                .exchangeFunction {
                    val body = Flux.just<DataBuffer>(DefaultDataBufferFactory.sharedInstance.wrap(bytes))
                    Mono.just(ClientResponse.create(HttpStatus.OK).body(body).build())
                }.build()
            return CollectDraftCarList(client, "test")
                .doAct(CollectCarListRequest(CarType.BUS, 1, 5000, 1..1))
                .single()
                .carNumber
        }
        val html = singleRowHtml().replace("11가1111", "서울12나3456")
        assertEquals("서울12나3456", collect(("\uFEFF" + html).toByteArray()))
        assertEquals("서울12나3456", collect(html.replace("TEST", "뷁").toByteArray(Charset.forName("MS949"))))
        for (invalid in listOf("11\uFFFD1111", "11&#xfffd;1111", "11?1111", "11A1111")) {
            assertFailsWith<RuntimeException> { collect(singleRowHtml().replace("11가1111", invalid).toByteArray()) }
        }
        assertFailsWith<IllegalStateException> { collect(html.toByteArray() + 0xff.toByte()) }
        assertFailsWith<IllegalArgumentException> { collect(html.replace("SELLER", "SELL&#xfffd;ER").toByteArray()) }
    }

    private fun singleRowHtml(): String {
        return """
            <html>
            <body>
            <table class="t_list mycar">
            <tbody>
              <tr>
                <td class="center"><span class="checkbox"><input type="checkbox" name="chk[]" value="99999999"></span>11가1111</td>
                <td></td>
                <td class="carName"><a href="javascript:;"><strong>HYUNDAI TEST</strong><div class="txt_comment type3">AUTO|BLACK|YARD|AGENCY|SELLER (010-0000-0000)</div></a></td>
                <td></td>
                <td></td>
                <td></td>
                <td class="right">1,000</td>
              </tr>
            </tbody>
            </table>
            </body>
            </html>
            """.trimIndent()
    }
}
