package jyk.bcar.configuration

import jyk.bcar.asset.ArchiveFirstCarImageProvider
import jyk.bcar.asset.CarImageProvider
import jyk.bcar.asset.ShadowCarImageProvider
import jyk.bcar.asset.SourceCarImageProvider
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.mockito.Mockito.mock
import org.springframework.boot.test.context.runner.ApplicationContextRunner

class UploadImageShadowConfigurationTest {
    @Test
    fun optsIntoShadowComparisonOnlyWithDedicatedConfiguration() {
        val source = mock(SourceCarImageProvider::class.java)
        val runner = ApplicationContextRunner()
            .withUserConfiguration(UploadImageShadowConfiguration::class.java)
            .withBean(SourceCarImageProvider::class.java, { source })

        runner.run {
            assertThat(it.getBean(CarImageProvider::class.java)).isSameAs(source)
            assertThat(it).doesNotHaveBean("uploadImageShadowR2")
        }
        val enabled = runner
            .withPropertyValues(
                "upload.image-shadow.enabled=true",
                "upload.image-shadow.reference-table=bcar-dev-asset-references",
                "upload.image-shadow.r2.endpoint=https://account.r2.cloudflarestorage.com",
                "upload.image-shadow.r2.bucket=bcar-image-storage",
                "upload.image-shadow.r2.access-key-id=test-id",
                "upload.image-shadow.r2.secret-access-key=test-key",
            )
        enabled.run {
            assertThat(it.getBean(CarImageProvider::class.java)).isInstanceOf(ShadowCarImageProvider::class.java)
        }
        enabled.withPropertyValues("upload.image-shadow.prefer-archive=true").run {
            assertThat(it.getBean(CarImageProvider::class.java)).isInstanceOf(ArchiveFirstCarImageProvider::class.java)
        }
        enabled.withPropertyValues("upload.image-shadow.archive-preview=true").run {
            assertThat(it.getBean(CarImageProvider::class.java)).isInstanceOf(ArchiveFirstCarImageProvider::class.java)
        }
    }
}
