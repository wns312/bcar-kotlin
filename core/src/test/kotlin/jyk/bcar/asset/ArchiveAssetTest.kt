package jyk.bcar.asset

import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class ArchiveAssetTest {
    private val firstTime = Instant.parse("2026-12-04T00:00:00Z")
    private val source = AssetSource("listing-1", "https://example.com/photo.jpg", AssetType.VEHICLE_IMAGE, 0)
    private val bytes = "abc".encodeToByteArray()

    @Test
    fun `identical bytes across listings share a private object but retain separate references`() = runTest {
        val storage = MemoryStorage()
        val references = MemoryReferences()
        val archive = archive(storage, references)
        val first = archive.execute(source, bytes, "image/jpeg")
        val second = archive.execute(source.copy(listingId = "listing-2"), bytes, "image/jpeg")

        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", first.asset.sha256)
        assertEquals("assets/sha256/ba/${first.asset.sha256}", first.asset.objectKey)
        assertEquals(3L, first.asset.sizeBytes)
        assertEquals(first.asset, second.asset)
        assertEquals(1, storage.objects.size)
        assertEquals(2, references.entries.size)
    }

    @Test
    fun `retry preserves first collection time and changed content preserves history`() = runTest {
        val storage = MemoryStorage()
        val references = MemoryReferences()
        val first = archive(storage, references).execute(source, bytes, "image/jpeg")
        val later = archive(storage, references, firstTime.plusSeconds(60))
        assertEquals(first, later.execute(source, bytes, "image/jpeg"))
        val changed = later.execute(source, "changed".encodeToByteArray(), "image/jpeg")

        assertEquals(firstTime.plusSeconds(60), changed.collectedAt)
        assertEquals(2, storage.objects.size)
        assertEquals(2, references.entries.size)
    }

    @Test
    fun `denied retention never writes even for a previously archived hash`() = runTest {
        val storage = MemoryStorage()
        val references = MemoryReferences()
        archive(storage, references).execute(source, bytes, "image/jpeg")
        val denied = ArchiveAsset({ false }, storage, references)

        assertFailsWith<IllegalStateException> {
            denied.execute(source.copy(listingId = "denied"), bytes, "image/jpeg")
        }
        assertEquals(1, storage.calls)
        assertEquals(1, references.entries.size)
    }

    @Test
    fun `empty payload never writes`() = runTest {
        val storage = MemoryStorage()
        val references = MemoryReferences()
        assertFailsWith<IllegalArgumentException> {
            archive(storage, references).execute(source, byteArrayOf(), "image/jpeg")
        }
        assertTrue(storage.objects.isEmpty())
        assertTrue(references.entries.isEmpty())
    }

    @Test
    fun `storage failure does not write a reference`() = runTest {
        val references = MemoryReferences()
        val storage = object : AssetArchiveStorage {
            override suspend fun putIfAbsent(asset: ArchivedAsset, bytes: ByteArray) {
                error("storage failure")
            }
        }
        assertFailsWith<IllegalStateException> {
            ArchiveAsset({ true }, storage, references).execute(source, bytes, "image/jpeg")
        }
        assertTrue(references.entries.isEmpty())
    }

    @Test
    fun `reference failure can be retried without duplicate objects`() = runTest {
        val storage = MemoryStorage()
        val references = MemoryReferences()
        val failing = object : AssetReferenceRepository {
            override suspend fun saveIfAbsent(reference: AssetReference): AssetReference {
                error("reference failure")
            }
        }
        assertFailsWith<IllegalStateException> {
            ArchiveAsset({ true }, storage, failing).execute(source, bytes, "image/jpeg")
        }
        assertEquals(1, storage.objects.size)
        archive(storage, references).execute(source, bytes, "image/jpeg")
        assertEquals(1, storage.objects.size)
        assertEquals(1, references.entries.size)
    }

    private fun archive(
        storage: MemoryStorage,
        references: MemoryReferences,
        at: Instant = firstTime,
    ) = ArchiveAsset({ true }, storage, references, Clock.fixed(at, ZoneOffset.UTC))

    private class MemoryStorage : AssetArchiveStorage {
        val objects = mutableMapOf<String, ArchivedAsset>()
        var calls = 0

        override suspend fun putIfAbsent(asset: ArchivedAsset, bytes: ByteArray) {
            calls++
            val existing = objects.putIfAbsent(asset.objectKey, asset)
            check(existing == null || existing == asset)
        }
    }

    private class MemoryReferences : AssetReferenceRepository {
        val entries = mutableMapOf<Pair<AssetSource, String>, AssetReference>()

        override suspend fun saveIfAbsent(reference: AssetReference): AssetReference =
            entries.getOrPut(reference.source to reference.asset.sha256) { reference }
    }
}
