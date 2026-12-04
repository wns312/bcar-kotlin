package jyk.bcar.asset

import jyk.bcar.domain.Car
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withTimeoutOrNull
import org.slf4j.LoggerFactory

/** Compare the bytes already downloaded for the upload, without making another source request. */
class ShadowCarImageProvider(
    private val source: CarImageProvider,
    private val stored: StoredCarImageProvider,
) : CarImageProvider {
    private val logger = LoggerFactory.getLogger(javaClass)

    override suspend fun load(car: Car, limit: Int): List<CarUploadImage> {
        val images = source.load(car, limit)
        if (images.isEmpty() || car.detailPageNum.isBlank()) return images
        val vehicle = AssetVehicle(car.carNumber, car.detailPageNum, car.detail?.images.orEmpty())
        try {
            val comparison = withTimeoutOrNull(6_000) {
                val versions = images.mapNotNull { image ->
                    vehicle.imageSource(image.order)?.let { AssetVersion(it, sha256Hex(image.bytes)) }
                }
                stored.compare(versions)
            }
            if (comparison == null) {
                logger.warn("Upload archive comparison timed out, images={}", images.size)
            } else {
                logger.info(
                    "Upload archive comparison, images={}, matched={}, missingVersion={}, missingObject={}",
                    images.size,
                    comparison.matched,
                    comparison.missingVersion,
                    comparison.missingObject,
                )
            }
        } catch (ex: CancellationException) {
            throw ex
        } catch (ex: Exception) {
            logger.warn("Upload archive comparison unavailable, images={}, error={}", images.size, ex.javaClass.simpleName)
        }
        return images
    }
}
