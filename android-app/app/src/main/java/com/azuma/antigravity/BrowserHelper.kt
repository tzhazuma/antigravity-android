package com.azuma.antigravity

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.widget.Toast
import androidx.browser.customtabs.CustomTabColorSchemeParams
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent

object BrowserHelper {

    fun openExternalUrl(
        context: Context,
        rawUrl: String,
        preferredBrowser: String = AppConfig.BROWSER_AUTO
    ): Boolean {
        val trimmed = rawUrl.trim()
        if (trimmed.isBlank()) return false

        val uri = try {
            Uri.parse(trimmed)
        } catch (_: Exception) {
            return false
        }

        if (!AppConfig.isSafeExternalWebUrl(trimmed)) {
            return launchGenericViewIntent(context, uri, null)
        }

        val normalizedPref = AppConfig.normalizeBrowserPreference(preferredBrowser)
        val explicitPackage = when (normalizedPref) {
            AppConfig.BROWSER_CHROME -> AppConfig.PACKAGE_CHROME
            AppConfig.BROWSER_EDGE -> AppConfig.PACKAGE_EDGE
            else -> null
        }

        val customTabPackage = resolveCustomTabsPackage(context, explicitPackage)
        if (customTabPackage != null) {
            if (launchCustomTab(context, uri, customTabPackage)) {
                return true
            }
        }

        if (explicitPackage != null && isPackageInstalled(context, explicitPackage)) {
            if (launchGenericViewIntent(context, uri, explicitPackage)) {
                return true
            }
        }

        return launchGenericViewIntent(context, uri, null)
    }

    private fun resolveCustomTabsPackage(context: Context, explicitPackage: String?): String? {
        if (explicitPackage != null) {
            if (!isPackageInstalled(context, explicitPackage)) {
                return null
            }
            return CustomTabsClient.getPackageName(context, listOf(explicitPackage), true)
        }
        return CustomTabsClient.getPackageName(
            context,
            listOf(AppConfig.PACKAGE_CHROME, AppConfig.PACKAGE_EDGE),
            false
        )
    }

    private fun launchCustomTab(context: Context, uri: Uri, targetPackage: String): Boolean {
        return try {
            val darkColors = CustomTabColorSchemeParams.Builder()
                .setToolbarColor(Color.parseColor("#101010"))
                .setNavigationBarColor(Color.parseColor("#101010"))
                .build()

            val customTabsIntent = CustomTabsIntent.Builder()
                .setColorScheme(CustomTabsIntent.COLOR_SCHEME_DARK)
                .setDefaultColorSchemeParams(darkColors)
                .setShowTitle(true)
                .setShareState(CustomTabsIntent.SHARE_STATE_ON)
                .build()

            customTabsIntent.intent.setPackage(targetPackage)
            if (context !is Activity) {
                customTabsIntent.intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            customTabsIntent.launchUrl(context, uri)
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun launchGenericViewIntent(
        context: Context,
        uri: Uri,
        targetPackage: String?
    ): Boolean {
        val intent = Intent(Intent.ACTION_VIEW, uri).apply {
            addCategory(Intent.CATEGORY_BROWSABLE)
            if (targetPackage != null) {
                setPackage(targetPackage)
            }
            if (context !is Activity) {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }
        return try {
            context.startActivity(intent)
            true
        } catch (_: ActivityNotFoundException) {
            if (targetPackage != null) {
                launchGenericViewIntent(context, uri, null)
            } else {
                Toast.makeText(context, "No browser available to open URL", Toast.LENGTH_SHORT).show()
                false
            }
        } catch (_: Exception) {
            false
        }
    }

    fun isPackageInstalled(context: Context, packageName: String): Boolean {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.packageManager.getPackageInfo(
                    packageName,
                    PackageManager.PackageInfoFlags.of(0)
                )
            } else {
                @Suppress("DEPRECATION")
                context.packageManager.getPackageInfo(packageName, 0)
            }
            true
        } catch (_: PackageManager.NameNotFoundException) {
            false
        }
    }
}
