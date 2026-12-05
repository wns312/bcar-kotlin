package jyk.bcar.asset

import jyk.bcar.domain.Car
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withTimeoutOrNull
import org.slf4j.LoggerFactory

class ArchiveFirstCarImageProvider(
    private val source: CarImageProvider,
    private val current: CurrentVehiclePhotoLookup,
    private val stored: StoredCarImageProvider,
    private val requireArchive: Boolean = false,
) : CarImageProvider {
    private val logger = LoggerFactory.getLogger(javaClass)

    override suspend fun load(car: Car, limit: Int): List<CarUploadImage> {
        val urls = car.detail?.images.orEmpty()
        if (!car.isActive || car.detailPageNum.isBlank() || urls.isEmpty() || limit == 0) return loadSource(car, limit)
        val vehicle = AssetVehicle(car.carNumber, car.detailPageNum, urls)
        val expected = urls.indices.take(limit).map { order -> vehicle.imageSource(order) ?: return loadSource(car, limit) }
        val fromArchive = try {
            withTimeoutOrNull(6_000) {
                val versions = current.findCurrent(vehicle, expected) ?: return@withTimeoutOrNull null
                if (versions.map(AssetVersion::source) != expected) return@withTimeoutOrNull null
                stored.load(versions)
            }
        } catch (ex: CancellationException) {
            throw ex
        } catch (ex: Exception) {
            logger.warn("Cannot use archived upload photos, error={}", ex.javaClass.simpleName)
            null
        }
        if (fromArchive != null) {
            logger.info("Loaded archived upload photos, images={}", fromArchive.size)
            return fromArchive
        }
        if (!requireArchive) logger.info("Using source upload photos, required={}", expected.size)
        return loadSource(car, limit)
    }

    private suspend fun loadSource(car: Car, limit: Int): List<CarUploadImage> {
        check(!requireArchive) { "R2 does not contain a complete verified set of photos for this vehicle." }
        return source.load(car, limit)
    }
}
