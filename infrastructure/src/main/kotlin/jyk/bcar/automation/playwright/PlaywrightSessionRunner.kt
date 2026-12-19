package jyk.bcar.automation.playwright

import com.microsoft.playwright.Browser
import com.microsoft.playwright.BrowserType
import com.microsoft.playwright.Page
import com.microsoft.playwright.Playwright
import jyk.bcar.configuration.PlaywrightProperties
import org.slf4j.LoggerFactory
import org.springframework.stereotype.Component

@Component
class PlaywrightSessionRunner(
    private val properties: PlaywrightProperties,
) {
    private val logger = LoggerFactory.getLogger(PlaywrightSessionRunner::class.java)

    internal fun launchOptions(uploadBaseUrl: String? = null): BrowserType.LaunchOptions {
        val args = mutableListOf(
            "--disable-background-timer-throttling",
            "--disable-backgrounding-occluded-windows",
            "--disable-renderer-backgrounding",
        )
        if (
            properties.browser.equals("chromium", ignoreCase = true) &&
            uploadBaseUrl.equals("grkcr.co.kr", ignoreCase = true)
        ) {
            // 구리 교차로의 만료된 와일드카드 인증서 공개키만 예외로 허용한다.
            // https://crt.sh/?id=22169792207 — 인증서 갱신 후 예외를 제거한다.
            args += "--ignore-certificate-errors-spki-list=u7afB9oKLNbB4fSkIBxczMwBYxDP9nOIbJkFV5vE8Cg="
        }
        return BrowserType
            .LaunchOptions()
            .setHeadless(properties.headless)
            .setSlowMo(properties.slowMoMs)
            .setArgs(args)
    }

    suspend fun <T> withSession(uploadBaseUrl: String? = null, block: suspend (PlaywrightSession) -> T): T {
        val playwright = Playwright.create()
        val options = launchOptions(uploadBaseUrl)

        val browser = when (properties.browser.lowercase()) {
            "chromium" -> playwright.chromium().launch(options)
            "firefox" -> playwright.firefox().launch(options)
            "webkit" -> playwright.webkit().launch(options)
            else -> throw IllegalArgumentException("Unsupported Playwright browser: '${properties.browser}'")
        }

        return try {
            block(PlaywrightSession(browser, properties))
        } finally {
            try {
                browser.close()
            } catch (ex: Exception) {
                logger.warn("Failed to close Playwright browser cleanly.", ex)
            } finally {
                try {
                    playwright.close()
                } catch (ex: Exception) {
                    logger.warn("Failed to close Playwright cleanly.", ex)
                }
            }
        }
    }
}

class PlaywrightSession internal constructor(
    private val browser: Browser,
    private val properties: PlaywrightProperties,
) {
    suspend fun <T> usePage(block: suspend (Page) -> T): T {
        val context = browser.newContext()
        context.setDefaultTimeout(properties.timeoutMs)
        try {
            val page = context.newPage()
            try {
                return block(page)
            } finally {
                page.close()
            }
        } finally {
            context.close()
        }
    }
}
