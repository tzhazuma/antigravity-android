package com.azuma.antigravity

import org.json.JSONObject
import java.net.URI
import java.util.Locale

data class HealthSnapshot(
    val ok: Boolean,
    val hubRunning: Boolean = false,
    val hubWsLaunchUrl: String? = null,
    val agyVersion: String? = null
)

object AppConfig {
    const val PREFS_NAME = "antigravity_prefs"
    const val PREF_UI_MODE = "ui_mode"
    const val PREF_OAUTH_BROWSER = "oauth_browser"
    const val PREF_TOP_BAR_HIDDEN = "top_bar_hidden"

    const val UI_MODE_STUDIO = "studio"
    const val UI_MODE_HUB = "hub"

    const val BROWSER_AUTO = "auto"
    const val BROWSER_CHROME = "chrome"
    const val BROWSER_EDGE = "edge"

    const val PACKAGE_CHROME = "com.android.chrome"
    const val PACKAGE_EDGE = "com.microsoft.emmx"

    const val STUDIO_URL = "http://localhost:4410/"
    const val LOOPBACK_API_BASE = "http://127.0.0.1:4410"
    const val HEALTH_URL = "$LOOPBACK_API_BASE/api/health"
    const val HUB_INFO_URL = "$LOOPBACK_API_BASE/api/hub/info"
    const val HUB_START_URL = "$LOOPBACK_API_BASE/api/hub/start"
    const val DEFAULT_HUB_PROXY_PORT = 4411

    const val TERMUX_PACKAGE = "com.termux"
    const val TERMUX_RUN_COMMAND_ACTION = "com.termux.RUN_COMMAND"
    const val TERMUX_RUN_COMMAND_SERVICE = "com.termux.app.RunCommandService"
    const val TERMUX_PERMISSION_RUN_COMMAND = "com.termux.permission.RUN_COMMAND"
    const val TERMUX_HOME = "/data/data/com.termux/files/home"
    const val AGY_ANDROID_BIN = "$TERMUX_HOME/.local/bin/agy-android"

    const val EXTRA_COMMAND_PATH = "com.termux.RUN_COMMAND_PATH"
    const val EXTRA_ARGUMENTS = "com.termux.RUN_COMMAND_ARGUMENTS"
    const val EXTRA_WORKDIR = "com.termux.RUN_COMMAND_WORKDIR"
    const val EXTRA_BACKGROUND = "com.termux.RUN_COMMAND_BACKGROUND"
    const val EXTRA_SESSION_ACTION = "com.termux.RUN_COMMAND_SESSION_ACTION"

    const val ACTION_ENGINE_RESTART_REQUESTED = "com.azuma.antigravity.ACTION_ENGINE_RESTART_REQUESTED"
    const val ACTION_ENGINE_STOPPED = "com.azuma.antigravity.ACTION_ENGINE_STOPPED"

    private val BLOCKED_AUTH_HOSTS = setOf(
        "accounts.google.com",
        "oauth2.googleapis.com",
        "auth.cloud.google"
    )

    fun isBlockedAuthHost(host: String?): Boolean {
        val normalized = host?.trim()?.lowercase(Locale.US) ?: return false
        return BLOCKED_AUTH_HOSTS.any { blocked ->
            normalized == blocked || normalized.endsWith(".$blocked")
        }
    }

    /**
     * Only localhost / 127.0.0.1 HTTP(S) URLs stay inside the WebView.
     * Any external URL (especially Google OAuth domains) must be handed off to an external browser.
     */
    fun isLocalAppUrl(rawUrl: String?): Boolean {
        if (rawUrl.isNullOrBlank()) return false
        val uri = try {
            URI(rawUrl.trim())
        } catch (_: Exception) {
            return false
        }
        val scheme = uri.scheme?.lowercase(Locale.US) ?: return false
        if (scheme != "http" && scheme != "https") return false
        val host = uri.host?.lowercase(Locale.US) ?: return false
        if (isBlockedAuthHost(host)) return false
        return host == "localhost" || host == "127.0.0.1"
    }

    fun isSafeExternalWebUrl(rawUrl: String?): Boolean {
        if (rawUrl.isNullOrBlank()) return false
        val uri = try {
            URI(rawUrl.trim())
        } catch (_: Exception) {
            return false
        }
        val scheme = uri.scheme?.lowercase(Locale.US) ?: return false
        return scheme == "http" || scheme == "https"
    }

    fun normalizeBrowserPreference(raw: String?): String {
        return when (raw?.trim()?.lowercase(Locale.US)) {
            BROWSER_CHROME, PACKAGE_CHROME -> BROWSER_CHROME
            BROWSER_EDGE, PACKAGE_EDGE -> BROWSER_EDGE
            else -> BROWSER_AUTO
        }
    }

    fun normalizeUiMode(raw: String?): String {
        return when (raw?.trim()?.lowercase(Locale.US)) {
            UI_MODE_HUB -> UI_MODE_HUB
            else -> UI_MODE_STUDIO
        }
    }

    fun parseHealthSnapshot(jsonStr: String): HealthSnapshot {
        return try {
            val root = JSONObject(jsonStr)
            val ok = root.optBoolean("ok", true)
            val hubObj = root.optJSONObject("hub")
            val hubRunning = hubObj?.optBoolean("running", false) ?: false
            val wsLaunchUrl = extractHubLaunchUrl(jsonStr)
            val agyVersion = root.optString("agyVersion", "").ifBlank { null }
            HealthSnapshot(
                ok = ok,
                hubRunning = hubRunning,
                hubWsLaunchUrl = wsLaunchUrl,
                agyVersion = agyVersion
            )
        } catch (_: Exception) {
            HealthSnapshot(ok = false)
        }
    }

    fun extractHubLaunchUrl(jsonStr: String): String? {
        return try {
            val root = JSONObject(jsonStr)
            val hubObj = root.optJSONObject("hub") ?: root
            val running = hubObj.optBoolean("running", root.optBoolean("running", true))
            if (!running) {
                return null
            }
            val proxyPort = hubObj.optInt("proxyPort", DEFAULT_HUB_PROXY_PORT)
                .takeIf { it in 1..65535 } ?: DEFAULT_HUB_PROXY_PORT

            val directWs = hubObj.optString("wsLaunchUrl", "").ifBlank {
                root.optString("wsLaunchUrl", "")
            }
            if (directWs.isNotBlank()) {
                return ensureHubProxyUrl(directWs, proxyPort)
            }

            val directLaunch = hubObj.optString("launchUrl", "").ifBlank {
                root.optString("launchUrl", "")
            }
            if (directLaunch.isNotBlank()) {
                return ensureHubProxyUrl(directLaunch, proxyPort)
            }

            val token = hubObj.optString("token", "").ifBlank {
                hubObj.optString("bootstrapToken", "").ifBlank {
                    root.optString("token", "").ifBlank {
                        root.optString("bootstrapToken", "")
                    }
                }
            }
            if (token.isNotBlank()) {
                return "http://localhost:$proxyPort/?useWebSocket=true#t=$token"
            }

            if (!running) null else null
        } catch (_: Exception) {
            null
        }
    }

    fun ensureHubProxyUrl(rawUrl: String, proxyPort: Int = DEFAULT_HUB_PROXY_PORT): String {
        return try {
            val uri = URI(rawUrl.trim())
            val fragment = uri.rawFragment
            val targetPort = if (uri.port == 4400 || uri.port <= 0) proxyPort else uri.port
            val query = uri.rawQuery?.takeIf { it.isNotBlank() } ?: "useWebSocket=true"
            val path = uri.rawPath?.takeIf { it.isNotBlank() } ?: "/"
            buildString {
                append("http://localhost:")
                append(targetPort)
                append(path)
                append("?")
                append(query)
                if (!fragment.isNullOrBlank()) {
                    append("#")
                    append(fragment)
                }
            }
        } catch (_: Exception) {
            rawUrl
        }
    }
}
