package jyk.bcar.source

import jyk.bcar.asset.DynamoDbAssetRequestGate
import jyk.bcar.automation.job.act.sources.CharSet
import jyk.bcar.automation.job.act.sources.detail.CollectDetailPageBytes
import jyk.bcar.automation.job.act.sources.detail.CollectDetailPageBytesRequest
import jyk.bcar.automation.job.act.sources.detail.DetailExtractor
import jyk.bcar.automation.job.act.sources.detail.DetailExtractorRequest
import jyk.bcar.domain.Car
import jyk.bcar.domain.CarDetail
import jyk.bcar.port.DetailCarSource
import jyk.bcar.port.DetailSourceUnavailable
import kotlinx.coroutines.CancellationException
import org.springframework.stereotype.Component
import org.springframework.web.reactive.function.client.WebClient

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
        } catch (e: Exception) {
            throw DetailSourceUnavailable("thebestcar detail request failed (${e::class.simpleName})", e)
        }
        return extractor.doAct(DetailExtractorRequest(bytes, CharSet.detect(bytes), baseUri = "", expectedPlate = car.carNumber))
    }
}
