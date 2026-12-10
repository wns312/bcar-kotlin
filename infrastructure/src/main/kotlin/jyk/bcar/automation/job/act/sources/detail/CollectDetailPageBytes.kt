package jyk.bcar.automation.job.act.sources.detail

import jyk.bcar.asset.AssetSourceHttpException
import jyk.bcar.asset.DynamoDbAssetRequestGate
import jyk.bcar.automation.job.act.JobAct
import jyk.bcar.automation.job.act.retryOnFailure
import kotlinx.coroutines.reactor.awaitSingle
import org.springframework.http.HttpHeaders
import org.springframework.web.reactive.function.client.WebClient
import reactor.core.publisher.Mono
import kotlin.time.Duration.Companion.seconds

class CollectDetailPageBytes(
    private val webClient: WebClient,
) : JobAct<CollectDetailPageBytesRequest, ByteArray> {
    companion object {
        private const val BASE_URI = "http://thebestcar.kr/car/carView.html?m_no="
        private const val REFERER_URI = "http://thebestcar.kr/mypage/mycar.html"
    }

    override suspend fun doAct(input: CollectDetailPageBytesRequest): ByteArray = fetch(input)

    suspend fun fetch(input: CollectDetailPageBytesRequest, gate: DynamoDbAssetRequestGate? = null): ByteArray =
        retryOnFailure(maxAttempts = 2, pause = 10.seconds) {
            gate?.acquire()
            try {
                request(input)
            } catch (e: AssetSourceHttpException) {
                gate?.pauseOn(e)
                throw e
            }
        }

    private suspend fun request(input: CollectDetailPageBytesRequest): ByteArray =
        webClient
            .get()
            .uri("${BASE_URI}${input.detailPageNum}")
            .header(
                HttpHeaders.ACCEPT,
                "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
            ).header(HttpHeaders.ACCEPT_ENCODING, "gzip, deflate")
            .header(HttpHeaders.ACCEPT_LANGUAGE, "ko-KR,ko;q=0.9")
            .header(HttpHeaders.CACHE_CONTROL, "no-cache")
            .header(HttpHeaders.HOST, "thebestcar.kr")
            .header(HttpHeaders.PRAGMA, "no-cache")
            .header(HttpHeaders.USER_AGENT, DetailUserAgents.values.random())
            .header(HttpHeaders.REFERER, REFERER_URI)
            .header("Upgrade-Insecure-Requests", "1")
            .retrieve()
            .onStatus({ it.value() == 403 || it.value() == 429 }) { response ->
                Mono.just(
                    AssetSourceHttpException(
                        response.statusCode().value(),
                        response.headers().asHttpHeaders().getFirst(HttpHeaders.RETRY_AFTER),
                    ),
                )
            }.toEntity(ByteArray::class.java)
            .awaitSingle()
            .let { entity ->
                // 차단 시 200에 빈 body를 주기도 한다. 호출자가 fetch 실패로 취급하도록 예외
                entity.body?.takeIf { it.isNotEmpty() }
                    ?: throw IllegalStateException("empty body, status=${entity.statusCode}")
            }
}

data class CollectDetailPageBytesRequest(
    val detailPageNum: String,
)
