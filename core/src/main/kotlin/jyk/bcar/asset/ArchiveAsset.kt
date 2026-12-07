package jyk.bcar.asset

import java.security.MessageDigest
import java.time.Clock
import java.time.Instant
import java.util.HexFormat

enum class AssetType {
    VEHICLE_IMAGE,
    PERFORMANCE_REPORT,
    PERFORMANCE_REPORT_SNAPSHOT,
    REGISTRATION_DOCUMENT,
}

/** The policy is evaluated per source reference, not per binary hash. */
data class AssetSource(
    val listingId: String,
    val sourceUrl: String,
    val type: AssetType,
    val order: Int,
    val carNumber: String? = null,
) {
    init {
        require(listingId.isNotBlank())
        require(sourceUrl.isNotBlank())
        require(order >= 0)
    }
}

data class ArchivedAsset(
    val sha256: String,
    val objectKey: String,
    val contentType: String,
    val sizeBytes: Long,
)

data class AssetReference(
    val source: AssetSource,
    val asset: ArchivedAsset,
    val collectedAt: Instant,
    val fetchedUrl: String? = null,
)

/** A current image is identified by its source and the hash of its bytes. */
data class AssetVersion(
    val source: AssetSource,
    val sha256: String,
)

fun interface AssetReferenceLookup {
    suspend fun findExact(versions: List<AssetVersion>): Map<AssetVersion, ArchivedAsset>
}

fun interface AssetObjectReader {
    /** Return verified bytes, or null when the object is absent. */
    suspend fun read(asset: ArchivedAsset): ByteArray?
}

fun sha256Hex(bytes: ByteArray): String = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))

fun interface AssetArchivePolicy {
    /** Implementations must deny unknown retention rights. This never grants publication rights. */
    fun canRetain(source: AssetSource): Boolean
}

interface AssetArchiveStorage {
    /**
     * Atomically create the private object if absent; an existing identical object is success.
     * Implementations must not overwrite existing data and must fail on conflicting metadata.
     */
    suspend fun putIfAbsent(
        asset: ArchivedAsset,
        bytes: ByteArray,
    )
}

interface AssetReferenceRepository {
    /**
     * Persist the reference idempotently using (source, asset.sha256) as identity.
     * Return the existing reference on retry, preserving its original collection time.
     */
    suspend fun saveIfAbsent(reference: AssetReference): AssetReference
}

/**
 * Archives already fetched and validated bytes. Network access and file validation belong
 * to the ingestion adapter. Storage and reference writes are retryable, not transactional.
 */
class ArchiveAsset(
    private val policy: AssetArchivePolicy,
    private val storage: AssetArchiveStorage,
    private val references: AssetReferenceRepository,
    private val clock: Clock = Clock.systemUTC(),
    private val keyPrefix: String = "assets/sha256",
) {
    suspend fun execute(
        source: AssetSource,
        bytes: ByteArray,
        contentType: String,
        fetchedUrl: String? = null,
    ): AssetReference {
        check(policy.canRetain(source)) { "Asset retention is not authorized" }
        require(bytes.isNotEmpty())
        require(contentType.isNotBlank())
        val snapshot = bytes.copyOf()
        val hash = sha256Hex(snapshot)
        val asset = ArchivedAsset(
            sha256 = hash,
            objectKey = "$keyPrefix/${hash.take(2)}/$hash",
            contentType = contentType,
            sizeBytes = snapshot.size.toLong(),
        )
        storage.putIfAbsent(asset, snapshot)
        return references.saveIfAbsent(AssetReference(source, asset, clock.instant(), fetchedUrl))
    }
}
