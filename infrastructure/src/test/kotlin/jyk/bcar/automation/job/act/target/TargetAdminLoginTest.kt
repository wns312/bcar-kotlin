package jyk.bcar.automation.job.act.target

import com.microsoft.playwright.Locator
import com.microsoft.playwright.Page
import com.microsoft.playwright.Response
import jyk.bcar.domain.TargetAdminUser
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import org.mockito.ArgumentMatchers.any
import org.mockito.ArgumentMatchers.anyString
import org.mockito.ArgumentMatchers.eq
import org.mockito.Mockito.mock
import org.mockito.Mockito.never
import org.mockito.Mockito.verify
import org.mockito.Mockito.`when`
import kotlin.test.assertContains
import kotlin.test.assertFailsWith

class TargetAdminLoginTest {
    private val user = TargetAdminUser("dealer", "test-password", "테스트", 200, "example.com")
    private val page = mock(Page::class.java)

    @Test
    fun reportsMaintenanceBeforeAttemptingToFillALoginForm() = runTest {
        mockLoginPage(404, "서비스 점검중")

        val error = assertFailsWith<IllegalStateException> { TargetAdminLogin(page).doAct(user) }

        assertContains(error.message.orEmpty(), "교차로 서비스 점검 중")
        assertContains(error.message.orEmpty(), "HTTP 404")
        verify(page, never()).locator(anyString())
    }

    @Test
    fun reportsAnHttpFailureSeparatelyFromMaintenance() = runTest {
        mockLoginPage(503, "Service unavailable")

        val error = assertFailsWith<IllegalStateException> { TargetAdminLogin(page).doAct(user) }

        assertContains(error.message.orEmpty(), "교차로 로그인 페이지 요청 실패")
        assertContains(error.message.orEmpty(), "HTTP 503")
        verify(page, never()).locator(anyString())
    }

    @Test
    fun submitsTheNormalLoginFormAndWaitsForTheManagementPage() = runTest {
        mockLoginPage(200, "교차로 로그인")
        val id = mock(Locator::class.java)
        val password = mock(Locator::class.java)
        val submit = mock(Locator::class.java)
        `when`(page.locator("#content > form > fieldset > div.form_inputbox > div:nth-child(1) > input")).thenReturn(id)
        `when`(page.locator("#content > form > fieldset > div.form_inputbox > div:nth-child(3) > input")).thenReturn(password)
        `when`(page.locator("#content > form > fieldset > span > input")).thenReturn(submit)

        TargetAdminLogin(page).doAct(user)

        verify(id).fill(user.id)
        verify(password).fill(user.password)
        verify(submit).click()
        verify(page).waitForURL(user.manageUrl)
    }

    private fun mockLoginPage(status: Int, title: String) {
        val response = mock(Response::class.java)
        `when`(response.status()).thenReturn(status)
        `when`(response.ok()).thenReturn(status in 200..299)
        `when`(page.navigate(eq(user.loginUrlRedirecting(user.manageUrl)), any(Page.NavigateOptions::class.java))).thenReturn(response)
        `when`(page.title()).thenReturn(title)
    }
}
