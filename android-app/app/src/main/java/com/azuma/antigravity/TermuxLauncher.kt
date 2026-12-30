package com.azuma.antigravity

import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.ContextCompat
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL

object TermuxLauncher {

    sealed class LaunchResult {
        data object Dispatched : LaunchResult()
        data class PermissionDenied(val reason: String) : LaunchResult()
        data object TermuxNotInstalled : LaunchResult()
        data class Failed(val reason: String) : LaunchResult()
    }

    data class HealthCheckResult(
        val reachable: Boolean,
        val snapshot: HealthSnapshot = HealthSnapshot(ok = false),
        val error: String? = null
    )

    sealed class HubResolveResult {
        data class Ready(val url: String) : HubResolveResult()
        data class Error(val reason: String) : HubResolveResult()
    }

    fun hasRunCommandPermission(context: Context): Boolean {
        return ContextCompat.checkSelfPermission(
            context,
            AppConfig.TERMUX_PERMISSION_RUN_COMMAND
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun isTermuxInstalled(context: Context): Boolean {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.packageManager.getPackageInfo(
                    AppConfig.TERMUX_PACKAGE,
                    PackageManager.PackageInfoFlags.of(0)
                )
            } else {
                @Suppress("DEPRECATION")
                context.packageManager.getPackageInfo(AppConfig.TERMUX_PACKAGE, 0)
            }
            true
        } catch (_: PackageManager.NameNotFoundException) {
            false
        }
    }

    fun buildRunCommandIntent(arguments: Array<String>): Intent {
        return Intent(AppConfig.TERMUX_RUN_COMMAND_ACTION).apply {
            setClassName(AppConfig.TERMUX_PACKAGE, AppConfig.TERMUX_RUN_COMMAND_SERVICE)
            putExtra(AppConfig.EXTRA_COMMAND_PATH, AppConfig.AGY_ANDROID_BIN)
            putExtra(AppConfig.EXTRA_ARGUMENTS, arguments)
            putExtra(AppConfig.EXTRA_WORKDIR, AppConfig.TERMUX_HOME)
            putExtra(AppConfig.EXTRA_BACKGROUND, true)
            putExtra(AppConfig.EXTRA_SESSION_ACTION, "0")
        }
    }

    fun dispatchAgyCommand(context: Context, arguments: Array<String>): LaunchResult {
        if (!isTermuxInstalled(context)) {
            return LaunchResult.TermuxNotInstalled
        }
        if (!hasRunCommandPermission(context)) {
            return LaunchResult.PermissionDenied(
                "Missing ${AppConfig.TERMUX_PERMISSION_RUN_COMMAND} permission."
            )
        }

        val intent = buildRunCommandIntent(arguments)
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                try {
                    context.startForegroundService(intent)
                } catch (_: IllegalStateException) {
                    context.startService(intent)
                }
            } else {
                context.startService(intent)
            }
            LaunchResult.Dispatched
        } catch (se: SecurityException) {
            LaunchResult.PermissionDenied(
                se.message ?: "SecurityException launching Termux RunCommandService."
            )
        } catch (e: Exception) {
            LaunchResult.Failed(e.message ?: "Unable to start Termux RunCommandService.")
        }
    }

    fun ensureEngineRunning(context: Context): LaunchResult {
        return dispatchAgyCommand(context, arrayOf("ensure-running"))
    }

    fun restartEngine(context: Context): LaunchResult {
        return dispatchAgyCommand(context, arrayOf("restart"))
    }

    fun stopEngine(context: Context): LaunchResult {
        return dispatchAgyCommand(context, arrayOf("stop"))
    }

    fun checkHealth(timeoutMs: Int = 1500): HealthCheckResult {
        var conn: HttpURLConnection? = null
        return try {
            val url = URL(AppConfig.HEALTH_URL)
            conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
                setRequestProperty("Accept", "application/json")
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.use { input ->
                BufferedReader(InputStreamReader(input)).readText()
            }.orEmpty()

            if (code in 200..299) {
                val snapshot = AppConfig.parseHealthSnapshot(body)
                HealthCheckResult(reachable = snapshot.ok, snapshot = snapshot)
            } else {
                HealthCheckResult(
                    reachable = false,
                    error = "HTTP $code from /api/health"
                )
            }
        } catch (e: Exception) {
            HealthCheckResult(
                reachable = false,
                error = e.message ?: "Connection failed"
            )
        } finally {
            conn?.disconnect()
        }
    }

    fun resolveOrStartHubUrl(): HubResolveResult {
        val infoResponse = httpRequest("GET", AppConfig.HUB_INFO_URL, null, 2500)
        if (infoResponse != null) {
            val existing = AppConfig.extractHubLaunchUrl(infoResponse)
            if (!existing.isNullOrBlank()) {
                return HubResolveResult.Ready(existing)
            }
        }

        val startResponse = httpRequest("POST", AppConfig.HUB_START_URL, "{}", 15000)
            ?: return HubResolveResult.Error("Failed to contact /api/hub/start on localhost:4410.")

        val startedUrl = AppConfig.extractHubLaunchUrl(startResponse)
        if (!startedUrl.isNullOrBlank()) {
            return HubResolveResult.Ready(startedUrl)
        }

        // Poll /api/hub/info briefly in case hub startup is asynchronous.
        repeat(20) {
            Thread.sleep(350)
            val polled = httpRequest("GET", AppConfig.HUB_INFO_URL, null, 2000)
            if (polled != null) {
                val readyUrl = AppConfig.extractHubLaunchUrl(polled)
                if (!readyUrl.isNullOrBlank()) {
                    return HubResolveResult.Ready(readyUrl)
                }
            }
        }
        return HubResolveResult.Error("Official Hub started but did not expose a launch token.")
    }

    private fun httpRequest(
        method: String,
        urlString: String,
        jsonBody: String?,
        timeoutMs: Int
    ): String? {
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL(urlString).openConnection() as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
                setRequestProperty("Accept", "application/json")
                if (jsonBody != null) {
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                }
            }
            if (jsonBody != null) {
                OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                    writer.write(jsonBody)
                    writer.flush()
                }
            }
            val code = conn.responseCode
            if (code in 200..299) {
                conn.inputStream.use { input ->
                    BufferedReader(InputStreamReader(input)).readText()
                }
            } else {
                null
            }
        } catch (_: Exception) {
            null
        } finally {
            conn?.disconnect()
        }
    }

    fun openAppSettings(context: Context) {
        val intent = Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package", context.packageName, null)
        ).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        try {
            context.startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            val fallback = Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(fallback)
        }
    }

    fun openTermuxApp(context: Context): Boolean {
        val launchIntent = context.packageManager.getLaunchIntentForPackage(AppConfig.TERMUX_PACKAGE)
            ?: Intent().apply {
                component = ComponentName(AppConfig.TERMUX_PACKAGE, "com.termux.app.TermuxActivity")
            }
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return try {
            context.startActivity(launchIntent)
            true
        } catch (_: Exception) {
            false
        }
    }
}
