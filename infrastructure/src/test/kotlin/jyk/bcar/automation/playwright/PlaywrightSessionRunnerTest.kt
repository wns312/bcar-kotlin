package jyk.bcar.automation.playwright

import jyk.bcar.configuration.PlaywrightProperties
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class PlaywrightSessionRunnerTest {
    private val runner = PlaywrightSessionRunner(PlaywrightProperties())

    @Test
    fun allowsOnlyTheKnownGuriKeyInItsUploadBrowser() {
        val defaults = runner.launchOptions().args
        val pin = "--ignore-certificate-errors-spki-list=u7afB9oKLNbB4fSkIBxczMwBYxDP9nOIbJkFV5vE8Cg="

        assertTrue(defaults.none { it.startsWith("--ignore-certificate-errors") })
        assertEquals(defaults + pin, runner.launchOptions("grkcr.co.kr").args)
        assertEquals(defaults + pin, runner.launchOptions("GRKCR.CO.KR").args)
        assertEquals(defaults, runner.launchOptions().args)
    }

    @Test
    fun leavesOtherUploadSitesAndBrowsersUnchanged() {
        val defaults = runner.launchOptions().args
        for (host in listOf("other.co.kr", "grkcr.co.kr.example", "fakegrkcr.co.kr", "grkcr.co.kr@other.test", "")) {
            assertEquals(defaults, runner.launchOptions(host).args)
        }
        for (browser in listOf("firefox", "webkit")) {
            val other = PlaywrightSessionRunner(PlaywrightProperties(browser = browser))
            assertEquals(defaults, other.launchOptions("grkcr.co.kr").args)
        }
    }
}
