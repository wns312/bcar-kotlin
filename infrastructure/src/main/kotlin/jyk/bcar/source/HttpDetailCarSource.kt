package jyk.bcar.source

import jyk.bcar.asset.AssetSourceHttpException
import jyk.bcar.asset.DynamoDbAssetRequestGate
import jyk.bcar.asset.asDetailFailure
import jyk.bcar.automation.job.act.sources.CharSet
import jyk.bcar.automation.job.act.sources.detail.CollectDetailPageBytes
import jyk.bcar.automation.job.act.sources.detail.CollectDetailPageBytesRequest
import jyk.bcar.automation.job.act.sources.detail.DetailExtractor
import jyk.bcar.automation.job.act.sources.detail.DetailExtractorRequest
import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail
import jyk.bcar.port.DetailCarSource
import jyk.bcar.port.DetailFailureOrigin
import jyk.bcar.port.DetailHttpFailure
import jyk.bcar.port.DetailSourceUnavailable
import kotlinx.coroutines.CancellationException
import org.springframework.http.HttpHeaders
import org.springframework.stereotype.Component
import org.springframework.web.reactive.function.client.WebClient
import org.springframework.web.reactive.function.client.WebClientResponseException

@Component
class HttpDetailCarSource(
    webClient: WebClient,
) : DetailCarSource {
    private val fetcher = CollectDetailPageBytes(webClient)
    private val extractor = DetailExtractor()

    override suspend fun collect(car: Car): CarDetail = collect(car, null)

    internal suspend fun collect(car: Car, gate: DynamoDbAssetRequestGate?): CarDetail {
        val bytes = try {
            fetcher.fetch(CollectDetailPageBytesRequest(car.detailPageNum), gate)
        } catch (e: CancellationException) {
            throw e
        } catch (e: AssetSourceHttpException) {
            throw e.asDetailFailure("thebestcar")
        } catch (e: WebClientResponseException) {
            throw DetailHttpFailure(
                "thebestcar",
                e.statusCode.value(),
                DetailFailureOrigin.HTTP,
                !e.headers.getFirst(HttpHeaders.RETRY_AFTER).isNullOrBlank(),
                e,
            )
        } catch (e: Exception) {
            throw DetailSourceUnavailable("thebestcar detail request failed (${e::class.simpleName})", e)
        }
        return extractor.doAct(DetailExtractorRequest(bytes, CharSet.detect(bytes), baseUri = "", expectedPlate = car.carNumber))
    }
}
