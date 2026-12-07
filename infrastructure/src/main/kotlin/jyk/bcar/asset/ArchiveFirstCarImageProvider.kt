package jyk.bcar.asset

import jyk.bcar.domain.Car
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withTimeoutOrNull
import org.slf4j.LoggerFactory
import kotlin.time.TimeSource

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
        val started = TimeSource.Monotonic.markNow()
        val result = try {
            withTimeoutOrNull(6_000) {
                val versions = current.findCurrent(vehicle, expected)
                    ?: return@withTimeoutOrNull ArchivedPhotoLoad.Unavailable(ArchiveFallbackReason.CURRENT_VERSION_UNAVAILABLE)
                if (versions.map(AssetVersion::source) != expected) {
                    return@withTimeoutOrNull ArchivedPhotoLoad.Unavailable(ArchiveFallbackReason.VERSION_MISMATCH)
                }
                stored.load(versions)
            } ?: ArchivedPhotoLoad.Unavailable(ArchiveFallbackReason.TIMEOUT)
        } catch (ex: CancellationException) {
            throw ex
        } catch (ex: Exception) {
            logger.warn("Cannot use archived upload photos, error={}", ex.javaClass.simpleName)
            ArchivedPhotoLoad.Unavailable(ArchiveFallbackReason.READ_ERROR)
        }
        when (result) {
            is ArchivedPhotoLoad.Ready -> {
                logger.info("Loaded archived upload photos, images={}", result.images.size)
                return result.images
            }
            is ArchivedPhotoLoad.Unavailable -> {
                val listing = vehicle.detailPageNum.takeIf { it.all(Char::isDigit) } ?: "unknown"
                val reason = result.reason.name.lowercase()
                val elapsedMs = started.elapsedNow().inWholeMilliseconds
                val photoOrder = result.order?.plus(1)
                if (requireArchive) {
                    logger.warn(
                        "Required archived upload photos unavailable, required={}, reason={}, listing={}, photoOrder={}, elapsedMs={}",
                        expected.size,
                        reason,
                        listing,
                        photoOrder,
                        elapsedMs,
                    )
                } else {
                    logger.info(
                        "Using source upload photos, required={}, reason={}, listing={}, photoOrder={}, elapsedMs={}",
                        expected.size,
                        reason,
                        listing,
                        photoOrder,
                        elapsedMs,
                    )
                }
            }
        }
        return loadSource(car, limit)
    }

    private suspend fun loadSource(car: Car, limit: Int): List<CarUploadImage> {
        check(!requireArchive) { "R2 does not contain a complete verified set of photos for this vehicle." }
        return source.load(car, limit)
    }
}
