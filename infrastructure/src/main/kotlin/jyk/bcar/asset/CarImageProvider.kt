package jyk.bcar.asset

import jyk.bcar.domain.Car
import kotlinx.coroutines.reactive.awaitFirstOrNull
import org.springframework.stereotype.Component
import org.springframework.web.reactive.function.client.WebClient

data class CarUploadImage(
    val order: Int,
    val bytes: ByteArray,
    val extension: String,
    val contentType: String = "image/$extension",
)

fun interface CarImageProvider {
    suspend fun load(car: Car, limit: Int): List<CarUploadImage>
}

@Component
class SourceCarImageProvider(
    private val webClient: WebClient,
) : CarImageProvider {
    override suspend fun load(car: Car, limit: Int): List<CarUploadImage> =
        car.detail?.images.orEmpty().take(limit).mapIndexedNotNull { order, url ->
            val bytes = webClient
                .get()
                .uri(url)
                .retrieve()
                .bodyToMono(ByteArray::class.java)
                .awaitFirstOrNull() ?: return@mapIndexedNotNull null
            CarUploadImage(order, bytes, url.substringAfterLast('.', "jpg").take(4))
        }
}
