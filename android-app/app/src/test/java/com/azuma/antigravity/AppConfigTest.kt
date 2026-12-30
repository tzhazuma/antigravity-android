package com.azuma.antigravity

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AppConfigTest {

    @Test
    fun localAppUrlsStayInWebView() {
        assertTrue(AppConfig.isLocalAppUrl("http://localhost:4410/"))
        assertTrue(AppConfig.isLocalAppUrl("http://127.0.0.1:4410/api/health"))
        assertTrue(AppConfig.isLocalAppUrl("http://localhost:4411/?useWebSocket=true#t=deadbeef"))
    }

    @Test
    fun oauthAndExternalUrlsAreHandedOffOutsideWebView() {
        assertFalse(AppConfig.isLocalAppUrl("https://accounts.google.com/o/oauth2/auth?client_id=123"))
        assertFalse(AppConfig.isLocalAppUrl("https://oauth2.googleapis.com/token"))
        assertFalse(AppConfig.isLocalAppUrl("https://auth.cloud.google/login"))
        assertFalse(AppConfig.isLocalAppUrl("https://antigravity.google/docs"))
        assertFalse(AppConfig.isLocalAppUrl("javascript:alert(1)"))
        assertFalse(AppConfig.isLocalAppUrl("file:///data/local/tmp/test.html"))
        assertFalse(AppConfig.isLocalAppUrl(""))
        assertFalse(AppConfig.isLocalAppUrl(null))
    }

    @Test
    fun blockedAuthHostDetection() {
        assertTrue(AppConfig.isBlockedAuthHost("accounts.google.com"))
        assertTrue(AppConfig.isBlockedAuthHost("oauth2.googleapis.com"))
        assertTrue(AppConfig.isBlockedAuthHost("auth.cloud.google"))
        assertFalse(AppConfig.isBlockedAuthHost("localhost"))
    }

    @Test
    fun extractHubLaunchUrlHandlesNestedAndDirectFormats() {
        val nested = """
            {
              "ok": true,
              "hub": {
                "running": true,
                "port": 4400,
                "proxyPort": 4411,
                "wsLaunchUrl": "http://localhost:4411/?useWebSocket=true#t=abc123"
              }
            }
        """.trimIndent()
        assertEquals(
            "http://localhost:4411/?useWebSocket=true#t=abc123",
            AppConfig.extractHubLaunchUrl(nested)
        )

        val directFrom4400 = """
            {
              "running": true,
              "proxyPort": 4411,
              "launchUrl": "http://127.0.0.1:4400/#t=998877"
            }
        """.trimIndent()
        assertEquals(
            "http://localhost:4411/?useWebSocket=true#t=998877",
            AppConfig.extractHubLaunchUrl(directFrom4400)
        )

        val stopped = """{"running": false, "wsLaunchUrl": "http://localhost:4411/?useWebSocket=true#t=stale"}"""
        assertNull(AppConfig.extractHubLaunchUrl(stopped))
    }

    @Test
    fun parseHealthSnapshotExtractsFields() {
        val json = """
            {
              "ok": true,
              "agyVersion": "1.5.9",
              "hub": {
                "running": true,
                "proxyPort": 4411,
                "wsLaunchUrl": "http://localhost:4411/?useWebSocket=true#t=cafe"
              }
            }
        """.trimIndent()
        val snapshot = AppConfig.parseHealthSnapshot(json)
        assertTrue(snapshot.ok)
        assertTrue(snapshot.hubRunning)
        assertEquals("1.5.9", snapshot.agyVersion)
        assertEquals("http://localhost:4411/?useWebSocket=true#t=cafe", snapshot.hubWsLaunchUrl)
    }

    @Test
    fun normalizersReturnExpectedValues() {
        assertEquals(AppConfig.BROWSER_CHROME, AppConfig.normalizeBrowserPreference("chrome"))
        assertEquals(AppConfig.BROWSER_CHROME, AppConfig.normalizeBrowserPreference("com.android.chrome"))
        assertEquals(AppConfig.BROWSER_EDGE, AppConfig.normalizeBrowserPreference("Edge"))
        assertEquals(AppConfig.BROWSER_AUTO, AppConfig.normalizeBrowserPreference("anything-else"))

        assertEquals(AppConfig.UI_MODE_HUB, AppConfig.normalizeUiMode("HUB"))
        assertEquals(AppConfig.UI_MODE_STUDIO, AppConfig.normalizeUiMode("studio"))
        assertEquals(AppConfig.UI_MODE_STUDIO, AppConfig.normalizeUiMode(null))
    }
}
