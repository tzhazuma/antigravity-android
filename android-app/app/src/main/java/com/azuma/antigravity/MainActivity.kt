package com.azuma.antigravity

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Message
import android.view.MenuItem
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.PopupMenu
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class MainActivity : AppCompatActivity() {

    private lateinit var rootContainer: View
    private lateinit var topControlBar: LinearLayout
    private lateinit var topBarDivider: View
    private lateinit var statusDot: View
    private lateinit var btnModeStudio: TextView
    private lateinit var btnModeHub: TextView
    private lateinit var btnOAuthBrowser: TextView
    private lateinit var btnRestartEngine: ImageButton
    private lateinit var btnHideTopBar: ImageButton
    private lateinit var restoreBarPill: LinearLayout
    private lateinit var webView: WebView

    private lateinit var startupOverlay: ScrollView
    private lateinit var tvStartupStatus: TextView
    private lateinit var startupProgress: ProgressBar
    private lateinit var errorActionsPanel: LinearLayout
    private lateinit var tvErrorTitle: TextView
    private lateinit var tvErrorDetail: TextView
    private lateinit var btnOpenPermissions: Button
    private lateinit var btnOpenTermux: Button
    private lateinit var btnRetryConnection: Button
    private lateinit var btnCopyCommand: TextView

    private val workerExecutor = Executors.newSingleThreadExecutor()
    private val isBootstrapping = AtomicBoolean(false)
    private var receiverRegistered = false

    @Volatile
    private var currentUiMode: String = AppConfig.UI_MODE_STUDIO

    @Volatile
    private var currentBrowserPref: String = AppConfig.BROWSER_AUTO

    @Volatile
    private var engineHealthy: Boolean = false

    @Volatile
    private var userStoppedService: Boolean = false

    private var topBarHidden: Boolean = false
    private var pendingFilePathCallback: ValueCallback<Array<Uri>>? = null

    private val prefs by lazy {
        getSharedPreferences(AppConfig.PREFS_NAME, Context.MODE_PRIVATE)
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = pendingFilePathCallback ?: return@registerForActivityResult
        pendingFilePathCallback = null

        val data = result.data
        val results: Array<Uri>? = if (result.resultCode == RESULT_OK && data != null) {
            val clip = data.clipData
            if (clip != null && clip.itemCount > 0) {
                Array(clip.itemCount) { index -> clip.getItemAt(index).uri }
            } else {
                WebChromeClient.FileChooserParams.parseResult(result.resultCode, data)
            }
        } else {
            null
        }
        callback.onReceiveValue(results)
    }

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { _ ->
        // Non-blocking: KeepAliveService continues either way.
    }

    private val runCommandPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            startBootstrapFlow(allowPermissionPrompt = false)
        } else {
            showStartupError(
                title = "Termux Permission Required",
                detail = "Allow \"Run commands in Termux environment\" in App Permissions, or start the engine directly in Termux."
            )
        }
    }

    private val engineBroadcastReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                AppConfig.ACTION_ENGINE_RESTART_REQUESTED -> {
                    userStoppedService = false
                    waitForEngineAfterRestart()
                }

                AppConfig.ACTION_ENGINE_STOPPED -> {
                    engineHealthy = false
                    userStoppedService = true
                    updateStatusDot(StatusState.OFFLINE)
                    showStartupError(
                        title = "Engine Stopped",
                        detail = "Antigravity background engine was stopped. Tap Retry Connection to restart it."
                    )
                }
            }
        }
    }

    private enum class StatusState {
        ONLINE,
        CONNECTING,
        OFFLINE
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        configureSystemBarsAndInsets()
        bindViews()
        restorePreferences()
        configureWebView()
        setupListeners()
        registerBackNavigation()
        registerEngineReceiver()
        requestNotificationPermissionIfNeeded()

        startBootstrapFlow(allowPermissionPrompt = true)
    }

    override fun onResume() {
        super.onResume()
        if (engineHealthy && !userStoppedService && !KeepAliveService.isRunning) {
            KeepAliveService.start(this, getString(R.string.notif_engine_body))
        }
        // If user just granted permission or started agy-android manually in Termux,
        // silently check /api/health and enter automatically if online.
        if (startupOverlay.visibility == View.VISIBLE &&
            errorActionsPanel.visibility == View.VISIBLE &&
            !isBootstrapping.get()
        ) {
            workerExecutor.execute {
                val health = TermuxLauncher.checkHealth(1200)
                if (health.reachable) {
                    runOnUiThread {
                        if (!isFinishing && !isDestroyed) {
                            engineHealthy = true
                            userStoppedService = false
                            KeepAliveService.start(this, getString(R.string.notif_engine_body))
                            updateStatusDot(StatusState.ONLINE)
                            loadCurrentMode(showLoadingOverlay = false)
                            hideStartupOverlay()
                        }
                    }
                }
            }
        }
    }

    override fun onDestroy() {
        if (receiverRegistered) {
            try {
                unregisterReceiver(engineBroadcastReceiver)
            } catch (_: Exception) {
            }
            receiverRegistered = false
        }
        pendingFilePathCallback?.onReceiveValue(null)
        pendingFilePathCallback = null

        webView.stopLoading()
        webView.removeJavascriptInterface(JS_BRIDGE_NAME)
        webView.destroy()

        workerExecutor.shutdownNow()
        super.onDestroy()
    }

    private fun configureSystemBarsAndInsets() {
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = false
        controller.isAppearanceLightNavigationBars = false

        val root = findViewById<View>(R.id.rootContainer)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, windowInsets ->
            val insets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime()
            )
            view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
            windowInsets
        }
    }

    private fun bindViews() {
        rootContainer = findViewById(R.id.rootContainer)
        topControlBar = findViewById(R.id.topControlBar)
        topBarDivider = findViewById(R.id.topBarDivider)
        statusDot = findViewById(R.id.statusDot)
        btnModeStudio = findViewById(R.id.btnModeStudio)
        btnModeHub = findViewById(R.id.btnModeHub)
        btnOAuthBrowser = findViewById(R.id.btnOAuthBrowser)
        btnRestartEngine = findViewById(R.id.btnRestartEngine)
        btnHideTopBar = findViewById(R.id.btnHideTopBar)
        restoreBarPill = findViewById(R.id.restoreBarPill)
        webView = findViewById(R.id.webView)

        startupOverlay = findViewById(R.id.startupOverlay)
        tvStartupStatus = findViewById(R.id.tvStartupStatus)
        startupProgress = findViewById(R.id.startupProgress)
        errorActionsPanel = findViewById(R.id.errorActionsPanel)
        tvErrorTitle = findViewById(R.id.tvErrorTitle)
        tvErrorDetail = findViewById(R.id.tvErrorDetail)
        btnOpenPermissions = findViewById(R.id.btnOpenPermissions)
        btnOpenTermux = findViewById(R.id.btnOpenTermux)
        btnRetryConnection = findViewById(R.id.btnRetryConnection)
        btnCopyCommand = findViewById(R.id.btnCopyCommand)
    }

    private fun restorePreferences() {
        currentUiMode = AppConfig.normalizeUiMode(
            prefs.getString(AppConfig.PREF_UI_MODE, AppConfig.UI_MODE_STUDIO)
        )
        currentBrowserPref = AppConfig.normalizeBrowserPreference(
            prefs.getString(AppConfig.PREF_OAUTH_BROWSER, AppConfig.BROWSER_AUTO)
        )
        topBarHidden = prefs.getBoolean(AppConfig.PREF_TOP_BAR_HIDDEN, false)

        updateModeToggleUi()
        updateBrowserButtonLabel()
        applyTopBarVisibility()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        val isDebuggable = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        if (isDebuggable) {
            WebView.setWebContentsDebuggingEnabled(true)
        }

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            javaScriptCanOpenWindowsAutomatically = true
            setSupportMultipleWindows(true)
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            useWideViewPort = true
            loadWithOverviewMode = true
        }

        webView.addJavascriptInterface(AntigravityJsBridge(), JS_BRIDGE_NAME)

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val targetUrl = request?.url?.toString().orEmpty()
                if (targetUrl.isBlank()) return false

                if (AppConfig.isLocalAppUrl(targetUrl)) {
                    return false
                }

                // Critical OAuth & external handoff: never load Google OAuth or external URLs in WebView.
                BrowserHelper.openExternalUrl(this@MainActivity, targetUrl, currentBrowserPref)
                return true
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (!url.isNullOrBlank() && AppConfig.isLocalAppUrl(url)) {
                    if (url.startsWith("http://localhost:4411") || url.startsWith("http://127.0.0.1:4411")) {
                        if (currentUiMode != AppConfig.UI_MODE_HUB) {
                            currentUiMode = AppConfig.UI_MODE_HUB
                            prefs.edit().putString(AppConfig.PREF_UI_MODE, currentUiMode).apply()
                            updateModeToggleUi()
                        }
                    } else if (url.startsWith("http://localhost:4410") || url.startsWith("http://127.0.0.1:4410")) {
                        if (currentUiMode != AppConfig.UI_MODE_STUDIO) {
                            currentUiMode = AppConfig.UI_MODE_STUDIO
                            prefs.edit().putString(AppConfig.PREF_UI_MODE, currentUiMode).apply()
                            updateModeToggleUi()
                        }
                    }
                    if (startupOverlay.visibility == View.VISIBLE &&
                        errorActionsPanel.visibility != View.VISIBLE &&
                        !isBootstrapping.get()
                    ) {
                        hideStartupOverlay()
                    }
                    updateStatusDot(StatusState.ONLINE)
                }
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame != true) return

                val errorCode = error?.errorCode ?: return
                val isConnectionFailure = errorCode == ERROR_CONNECT ||
                    errorCode == ERROR_HOST_LOOKUP ||
                    errorCode == ERROR_TIMEOUT ||
                    errorCode == ERROR_IO

                if (isConnectionFailure) {
                    updateStatusDot(StatusState.OFFLINE)
                    showStartupError(
                        title = "Local Engine Unreachable",
                        detail = "Could not connect to ${request.url}. Start the Termux runtime or retry."
                    )
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                pendingFilePathCallback?.onReceiveValue(null)
                pendingFilePathCallback = filePathCallback

                val allowMultiple =
                    fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE

                val chooserIntent = try {
                    fileChooserParams?.createIntent()?.apply {
                        if (allowMultiple) {
                            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                        }
                    } ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                        if (allowMultiple) {
                            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                        }
                    }
                } catch (_: Exception) {
                    Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                    }
                }

                return try {
                    fileChooserLauncher.launch(chooserIntent)
                    true
                } catch (_: Exception) {
                    pendingFilePathCallback?.onReceiveValue(null)
                    pendingFilePathCallback = null
                    false
                }
            }

            override fun onCreateWindow(
                view: WebView?,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: Message?
            ): Boolean {
                val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false
                val tempWebView = WebView(this@MainActivity)
                tempWebView.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(
                        innerView: WebView?,
                        request: WebResourceRequest?
                    ): Boolean {
                        val url = request?.url?.toString().orEmpty()
                        if (url.isNotBlank()) {
                            if (AppConfig.isLocalAppUrl(url)) {
                                webView.loadUrl(url)
                            } else {
                                BrowserHelper.openExternalUrl(
                                    this@MainActivity,
                                    url,
                                    currentBrowserPref
                                )
                            }
                        }
                        tempWebView.post {
                            tempWebView.stopLoading()
                            tempWebView.destroy()
                        }
                        return true
                    }
                }
                transport.webView = tempWebView
                resultMsg.sendToTarget()
                return true
            }
        }
    }

    private fun setupListeners() {
        btnModeStudio.setOnClickListener {
            switchToMode(AppConfig.UI_MODE_STUDIO, forceReload = currentUiMode != AppConfig.UI_MODE_STUDIO)
        }

        btnModeHub.setOnClickListener {
            switchToMode(AppConfig.UI_MODE_HUB, forceReload = true)
        }

        btnOAuthBrowser.setOnClickListener { anchor ->
            showBrowserPreferenceMenu(anchor)
        }

        btnRestartEngine.setOnClickListener {
            restartEngineFlow()
        }

        btnHideTopBar.setOnClickListener {
            setTopBarHidden(true)
        }

        restoreBarPill.setOnClickListener {
            setTopBarHidden(false)
        }

        btnOpenPermissions.setOnClickListener {
            if (!TermuxLauncher.hasRunCommandPermission(this) &&
                shouldShowRequestPermissionRationale(AppConfig.TERMUX_PERMISSION_RUN_COMMAND)
            ) {
                runCommandPermissionLauncher.launch(AppConfig.TERMUX_PERMISSION_RUN_COMMAND)
            } else {
                TermuxLauncher.openAppSettings(this)
            }
        }

        btnOpenTermux.setOnClickListener {
            if (!TermuxLauncher.openTermuxApp(this)) {
                Toast.makeText(this, "Termux app is not installed.", Toast.LENGTH_SHORT).show()
            }
        }

        btnRetryConnection.setOnClickListener {
            startBootstrapFlow(allowPermissionPrompt = false)
        }

        btnCopyCommand.setOnClickListener {
            copyTextToClipboard(getString(R.string.manual_command))
        }
    }

    private fun registerBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (startupOverlay.visibility != View.VISIBLE && webView.canGoBack()) {
                    webView.goBack()
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })
    }

    private fun registerEngineReceiver() {
        val filter = IntentFilter().apply {
            addAction(AppConfig.ACTION_ENGINE_RESTART_REQUESTED)
            addAction(AppConfig.ACTION_ENGINE_STOPPED)
        }
        ContextCompat.registerReceiver(
            this,
            engineBroadcastReceiver,
            filter,
            ContextCompat.RECEIVER_NOT_EXPORTED
        )
        receiverRegistered = true
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    private fun startBootstrapFlow(allowPermissionPrompt: Boolean) {
        if (!isBootstrapping.compareAndSet(false, true)) return

        userStoppedService = false
        showStartupLoading(getString(R.string.status_checking))
        updateStatusDot(StatusState.CONNECTING)
        if (TermuxLauncher.isTermuxInstalled(this) && TermuxLauncher.hasRunCommandPermission(this)) {
            KeepAliveService.start(this, getString(R.string.status_bootstrapping))
        }

        workerExecutor.execute {
            try {
                val initialHealth = TermuxLauncher.checkHealth(1500)
                if (initialHealth.reachable) {
                    onEngineHealthy()
                    return@execute
                }

                if (!TermuxLauncher.isTermuxInstalled(this)) {
                    runOnUiThread {
                        showStartupError(
                            title = "Termux Not Installed",
                            detail = "Install Termux (com.termux) and run install.sh before launching Antigravity."
                        )
                    }
                    return@execute
                }

                if (!TermuxLauncher.hasRunCommandPermission(this)) {
                    if (allowPermissionPrompt) {
                        runOnUiThread {
                            isBootstrapping.set(false)
                            runCommandPermissionLauncher.launch(AppConfig.TERMUX_PERMISSION_RUN_COMMAND)
                        }
                        return@execute
                    } else {
                        runOnUiThread {
                            showStartupError(
                                title = "Termux Permission Required",
                                detail = "Grant \"Run commands in Termux environment\" in App Permissions, or run agy-android ensure-running inside Termux."
                            )
                        }
                        return@execute
                    }
                }

                runOnUiThread {
                    tvStartupStatus.text = getString(R.string.status_bootstrapping)
                }

                when (val launch = TermuxLauncher.ensureEngineRunning(this)) {
                    is TermuxLauncher.LaunchResult.Dispatched -> {
                        pollHealthUntilReady()
                    }

                    is TermuxLauncher.LaunchResult.PermissionDenied -> {
                        runOnUiThread {
                            showStartupError(
                                title = "Termux Permission Denied",
                                detail = "${launch.reason}\nGrant Termux permission or enable allow-external-apps = true in ~/.termux/termux.properties."
                            )
                        }
                    }

                    is TermuxLauncher.LaunchResult.TermuxNotInstalled -> {
                        runOnUiThread {
                            showStartupError(
                                title = "Termux Not Installed",
                                detail = "Termux (com.termux) was not found on this device."
                            )
                        }
                    }

                    is TermuxLauncher.LaunchResult.Failed -> {
                        runOnUiThread {
                            showStartupError(
                                title = "Failed to Launch Termux Engine",
                                detail = launch.reason
                            )
                        }
                    }
                }
            } finally {
                isBootstrapping.set(false)
            }
        }
    }

    private fun restartEngineFlow() {
        if (!isBootstrapping.compareAndSet(false, true)) return

        userStoppedService = false
        showStartupLoading("Restarting Termux engine…")
        updateStatusDot(StatusState.CONNECTING)

        workerExecutor.execute {
            try {
                when (val launch = TermuxLauncher.restartEngine(this)) {
                    is TermuxLauncher.LaunchResult.Dispatched -> {
                        Thread.sleep(700)
                        pollHealthUntilReady()
                    }

                    is TermuxLauncher.LaunchResult.PermissionDenied -> {
                        runOnUiThread {
                            showStartupError(
                                title = "Termux Permission Denied",
                                detail = launch.reason
                            )
                        }
                    }

                    is TermuxLauncher.LaunchResult.TermuxNotInstalled -> {
                        runOnUiThread {
                            showStartupError(
                                title = "Termux Not Installed",
                                detail = "Install Termux to run the local Antigravity runtime."
                            )
                        }
                    }

                    is TermuxLauncher.LaunchResult.Failed -> {
                        runOnUiThread {
                            showStartupError(
                                title = "Restart Failed",
                                detail = launch.reason
                            )
                        }
                    }
                }
            } finally {
                isBootstrapping.set(false)
            }
        }
    }

    private fun waitForEngineAfterRestart() {
        if (!isBootstrapping.compareAndSet(false, true)) return
        showStartupLoading("Restarting Termux engine…")
        updateStatusDot(StatusState.CONNECTING)
        workerExecutor.execute {
            try {
                Thread.sleep(600)
                pollHealthUntilReady()
            } finally {
                isBootstrapping.set(false)
            }
        }
    }

    private fun pollHealthUntilReady() {
        val maxAttempts = 45
        for (attempt in 1..maxAttempts) {
            if (isFinishing || isDestroyed) return
            val elapsedSec = (attempt * 400) / 1000
            runOnUiThread {
                tvStartupStatus.text = if (elapsedSec > 0) {
                    "Waiting for localhost:4410… (${elapsedSec}s)"
                } else {
                    getString(R.string.status_waiting_health)
                }
            }
            val result = TermuxLauncher.checkHealth(1200)
            if (result.reachable) {
                onEngineHealthy()
                return
            }
            Thread.sleep(400)
        }

        runOnUiThread {
            showStartupError(
                title = "Engine Startup Timed Out",
                detail = "localhost:4410/api/health did not respond. Make sure allow-external-apps = true is set in ~/.termux/termux.properties and agy-android is installed."
            )
        }
    }

    private fun onEngineHealthy() {
        engineHealthy = true
        runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            if (!userStoppedService) {
                KeepAliveService.start(this, getString(R.string.notif_engine_body))
            }
            updateStatusDot(StatusState.ONLINE)
            loadCurrentMode(showLoadingOverlay = false)
        }
    }

    private fun switchToMode(mode: String, forceReload: Boolean = false) {
        val normalized = AppConfig.normalizeUiMode(mode)
        val changed = normalized != currentUiMode
        currentUiMode = normalized
        prefs.edit().putString(AppConfig.PREF_UI_MODE, currentUiMode).apply()
        updateModeToggleUi()

        if (changed || forceReload || webView.url.isNullOrBlank()) {
            loadCurrentMode(showLoadingOverlay = (normalized == AppConfig.UI_MODE_HUB))
        }
    }

    private fun loadCurrentMode(showLoadingOverlay: Boolean) {
        if (currentUiMode == AppConfig.UI_MODE_STUDIO) {
            webView.loadUrl(AppConfig.STUDIO_URL)
            hideStartupOverlay()
            return
        }

        if (showLoadingOverlay) {
            showStartupLoading(getString(R.string.status_starting_hub))
        } else {
            tvStartupStatus.text = getString(R.string.status_starting_hub)
        }

        workerExecutor.execute {
            when (val hubResult = TermuxLauncher.resolveOrStartHubUrl()) {
                is TermuxLauncher.HubResolveResult.Ready -> {
                    runOnUiThread {
                        if (!isFinishing && !isDestroyed) {
                            val currentBase = webView.url?.substringBefore('#')
                            val targetBase = hubResult.url.substringBefore('#')
                            if (currentBase != null && currentBase == targetBase) {
                                webView.loadUrl("about:blank")
                            }
                            webView.loadUrl(hubResult.url)
                            hideStartupOverlay()
                        }
                    }
                }

                is TermuxLauncher.HubResolveResult.Error -> {
                    runOnUiThread {
                        if (!isFinishing && !isDestroyed) {
                            if (webView.url.isNullOrBlank()) {
                                showStartupError(
                                    title = "Failed to Start Official Hub",
                                    detail = hubResult.reason
                                )
                            } else {
                                hideStartupOverlay()
                                currentUiMode = AppConfig.UI_MODE_STUDIO
                                prefs.edit().putString(AppConfig.PREF_UI_MODE, currentUiMode).apply()
                                updateModeToggleUi()
                                Toast.makeText(
                                    this,
                                    "Official Hub unavailable: ${hubResult.reason}",
                                    Toast.LENGTH_LONG
                                ).show()
                            }
                        }
                    }
                }
            }
        }
    }

    private fun updateModeToggleUi() {
        val isStudio = currentUiMode == AppConfig.UI_MODE_STUDIO
        if (isStudio) {
            btnModeStudio.setBackgroundResource(R.drawable.bg_segmented_active)
            btnModeStudio.setTextColor(ContextCompat.getColor(this, R.color.antigravity_fg_bright))
            btnModeHub.background = null
            btnModeHub.setTextColor(ContextCompat.getColor(this, R.color.antigravity_fg_muted))
        } else {
            btnModeHub.setBackgroundResource(R.drawable.bg_segmented_active)
            btnModeHub.setTextColor(ContextCompat.getColor(this, R.color.antigravity_fg_bright))
            btnModeStudio.background = null
            btnModeStudio.setTextColor(ContextCompat.getColor(this, R.color.antigravity_fg_muted))
        }
    }

    private fun showBrowserPreferenceMenu(anchor: View) {
        val popup = PopupMenu(this, anchor)
        popup.menu.add(0, 1, 0, "Auto / System").apply {
            isCheckable = true
            isChecked = currentBrowserPref == AppConfig.BROWSER_AUTO
        }
        popup.menu.add(0, 2, 1, "Chrome").apply {
            isCheckable = true
            isChecked = currentBrowserPref == AppConfig.BROWSER_CHROME
        }
        popup.menu.add(0, 3, 2, "Edge").apply {
            isCheckable = true
            isChecked = currentBrowserPref == AppConfig.BROWSER_EDGE
        }
        popup.menu.setGroupCheckable(0, true, true)

        popup.setOnMenuItemClickListener { item: MenuItem ->
            val selected = when (item.itemId) {
                2 -> AppConfig.BROWSER_CHROME
                3 -> AppConfig.BROWSER_EDGE
                else -> AppConfig.BROWSER_AUTO
            }
            currentBrowserPref = selected
            prefs.edit().putString(AppConfig.PREF_OAUTH_BROWSER, selected).apply()
            updateBrowserButtonLabel()
            true
        }
        popup.show()
    }

    private fun updateBrowserButtonLabel() {
        btnOAuthBrowser.text = when (currentBrowserPref) {
            AppConfig.BROWSER_CHROME -> getString(R.string.oauth_browser_chrome)
            AppConfig.BROWSER_EDGE -> getString(R.string.oauth_browser_edge)
            else -> getString(R.string.oauth_browser_auto)
        }
    }

    private fun setTopBarHidden(hidden: Boolean) {
        topBarHidden = hidden
        prefs.edit().putBoolean(AppConfig.PREF_TOP_BAR_HIDDEN, hidden).apply()
        applyTopBarVisibility()
    }

    private fun applyTopBarVisibility() {
        if (topBarHidden) {
            topControlBar.visibility = View.GONE
            topBarDivider.visibility = View.GONE
            restoreBarPill.visibility = View.VISIBLE
        } else {
            topControlBar.visibility = View.VISIBLE
            topBarDivider.visibility = View.VISIBLE
            restoreBarPill.visibility = View.GONE
        }
    }

    private fun updateStatusDot(state: StatusState) {
        val colorRes = when (state) {
            StatusState.ONLINE -> R.color.antigravity_success
            StatusState.CONNECTING -> R.color.antigravity_warning
            StatusState.OFFLINE -> R.color.antigravity_error
        }
        runOnUiThread {
            statusDot.backgroundTintList = ColorStateList.valueOf(
                ContextCompat.getColor(this, colorRes)
            )
        }
    }

    private fun showStartupLoading(statusText: String) {
        runOnUiThread {
            startupOverlay.visibility = View.VISIBLE
            startupProgress.visibility = View.VISIBLE
            errorActionsPanel.visibility = View.GONE
            tvStartupStatus.text = statusText
        }
    }

    private fun showStartupError(title: String, detail: String) {
        engineHealthy = false
        KeepAliveService.stop(this)
        updateStatusDot(StatusState.OFFLINE)
        runOnUiThread {
            startupOverlay.visibility = View.VISIBLE
            startupProgress.visibility = View.GONE
            errorActionsPanel.visibility = View.VISIBLE
            tvStartupStatus.text = "Engine unavailable"
            tvErrorTitle.text = title
            tvErrorDetail.text = detail
        }
    }

    private fun hideStartupOverlay() {
        runOnUiThread {
            startupOverlay.visibility = View.GONE
            errorActionsPanel.visibility = View.GONE
        }
    }

    private fun copyTextToClipboard(text: String) {
        val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
        clipboard.setPrimaryClip(ClipData.newPlainText("Antigravity", text))
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            Toast.makeText(this, "Copied to clipboard", Toast.LENGTH_SHORT).show()
        }
    }

    inner class AntigravityJsBridge {

        @JavascriptInterface
        fun openAuthUrl(url: String) {
            openAuthUrl(url, null)
        }

        @JavascriptInterface
        fun openAuthUrl(url: String, preferredBrowser: String?) {
            val trimmed = url.trim()
            if (!AppConfig.isSafeExternalWebUrl(trimmed)) return
            val browserToUse = if (preferredBrowser.isNullOrBlank()) {
                currentBrowserPref
            } else {
                AppConfig.normalizeBrowserPreference(preferredBrowser)
            }
            runOnUiThread {
                BrowserHelper.openExternalUrl(this@MainActivity, trimmed, browserToUse)
            }
        }

        @JavascriptInterface
        fun setUiMode(mode: String) {
            val targetMode = AppConfig.normalizeUiMode(mode)
            runOnUiThread {
                switchToMode(targetMode, forceReload = true)
            }
        }

        @JavascriptInterface
        fun restartEngine() {
            runOnUiThread {
                restartEngineFlow()
            }
        }

        @JavascriptInterface
        fun showNotification(title: String, body: String) {
            KeepAliveService.showAlertNotification(applicationContext, title, body)
        }

        @JavascriptInterface
        fun copyToClipboard(text: String) {
            runOnUiThread {
                copyTextToClipboard(text)
            }
        }

        @JavascriptInterface
        fun getAppInfo(): String {
            return JSONObject().apply {
                put("versionName", BuildConfig.VERSION_NAME)
                put("versionCode", BuildConfig.VERSION_CODE)
                put("packageName", packageName)
                put("uiMode", currentUiMode)
                put("preferredBrowser", currentBrowserPref)
                put("hasTermuxPermission", TermuxLauncher.hasRunCommandPermission(this@MainActivity))
                put("termuxInstalled", TermuxLauncher.isTermuxInstalled(this@MainActivity))
            }.toString()
        }
    }

    companion object {
        private const val JS_BRIDGE_NAME = "AntigravityAndroid"
    }
}
