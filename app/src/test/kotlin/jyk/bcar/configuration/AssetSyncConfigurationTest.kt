package jyk.bcar.configuration

import org.junit.jupiter.api.Test
import org.springframework.boot.context.properties.bind.Binder
import org.springframework.boot.context.properties.source.MapConfigurationPropertySource
import java.net.URI
import kotlin.test.assertEquals

class AssetSyncConfigurationTest {
    @Test
    fun bindsExplicitApprovalsAndTheCommonBucket() {
        val url = "https://example.com/photos/1.png"
        val properties = Binder(
            MapConfigurationPropertySource(
                mapOf(
                    "bcar.asset.reference-table" to "bcar-dev-asset-references",
                    "bcar.asset.r2.endpoint" to "https://account.r2.cloudflarestorage.com",
                    "bcar.asset.r2.bucket" to "bcar-image-storage",
                    "bcar.asset.r2.access-key-id" to "test-id",
                    "bcar.asset.r2.secret-access-key" to "test-key",
                    "bcar.asset.images[0].listing-id" to "source:123",
                    "bcar.asset.images[0].source-url" to "/photos/1.png",
                    "bcar.asset.images[0].order" to "0",
                    "bcar.asset.images[0].base-uri" to "https://example.com/listings/123",
                    "bcar.asset.images[0].allowed-urls[0]" to url,
                ),
            ),
        ).bind("bcar.asset", AssetSyncSettings::class.java).get()

        assertEquals("bcar-image-storage", properties.r2.bucket)
        assertEquals("bcar-dev-asset-references", properties.referenceTable)
        assertEquals(
            "source:123",
            properties.images
                .single()
                .request.source.listingId,
        )
        assertEquals(setOf(URI(url)), properties.images.single().allowedUrls)
    }
}
