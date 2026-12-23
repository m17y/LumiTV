package app.lumi.mobile

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.ApplicationInfo
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.Settings
import android.view.View
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import app.lumi.tv.net.AddressFamily
import app.lumi.tv.net.DiagLog
import java.io.File
import java.net.Inet4Address
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class MainActivity : Activity() {
    private lateinit var rootLayout: FrameLayout
    private lateinit var webView: WebView
    private var proxyServer: LocalProxyServer? = null
    private var mobileUpdater: MobileUpdater? = null
    private var pendingInstallApk: File? = null
    private var customView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null
    private var webFullscreen = false
    private var webFullscreenOrientation: String? = null
    private var orientationBeforeFullscreen: Int? = null
    private var lastInsetsCss: String = ""
    private var backInvokedCallback: Any? = null
    private var backInFlight: Boolean = false
    private var lastBackExitPromptMs: Long = 0L
    private var exitToast: Toast? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Measured before the first catalogue request, so playback never waits on the probe.
        AddressFamily.warm(this)
        WebView.setWebContentsDebuggingEnabled(applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0)
        configureEdgeToEdge()
        if (isPhone()) {
            requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        }

        rootLayout = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#0E0D0B"))
        }
        setContentView(rootLayout)

        // 品牌改名会把 WebView 存储目录从 panda-storage 换成 lumi-storage。applicationId 未变，
        // 升级安装时旧目录仍在同一个 filesDir 下，先迁移以保住已有的收藏与播放进度。
        val storageDir = File(filesDir, "lumi-storage")
        val legacyStorageDir = File(filesDir, "panda-storage")
        if (!storageDir.exists() && legacyStorageDir.isDirectory) legacyStorageDir.renameTo(storageDir)
        val updatesDir = File(cacheDir, "updates")
        val versionName = readAppVersion()
        val abi = Build.SUPPORTED_ABIS.firstOrNull() ?: "arm64-v8a"
        // The diagnostic buffer has to describe the device it came from: a log that says "connect
        // timed out" is only actionable next to the transport it timed out on.
        DiagLog.deviceSummary =
            "$versionName · ${Build.MANUFACTURER} ${Build.MODEL} · Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT}) · $abi"
        DiagLog.networkProvider = { describeNetwork() }
        val updater = MobileUpdater(updatesDir = updatesDir, appVersion = versionName)
        mobileUpdater = updater
        val server = LocalProxyServer(
            staticAssetProvider = { relPath -> readWebAsset(relPath) },
            storageRoot = storageDir,
            appVersion = versionName,
            arch = abi,
            onNativeAction = { action -> runOnUiThread { handleNativeAction(action) } },
            updater = updater,
            onInstallApk = { apk -> requestInstallApkSync(apk) },
            context = applicationContext,
        )
        val dlna = Dlna()
        server.casting = MobileCasting({ discoverReceivers(dlna) }, dlna, server::prepareCast)
        server.start()
        proxyServer = server
        watchNetwork()

        webView = createWebView(server)
        rootLayout.addView(
            webView,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )

        ViewCompat.setOnApplyWindowInsetsListener(rootLayout) { _, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            val density = resources.displayMetrics.density.coerceAtLeast(1f)
            val top = bars.top / density
            val bottom = bars.bottom / density
            val left = bars.left / density
            val right = bars.right / density
            // 系统会在 loadUrl 之前就把 insets 递过来，那时文档还不存在：
            // documentElement 是 null，直接改它的 style 会抛
            // "Cannot read properties of null (reading 'style')"，每启动一次记两条错误。
            // 页面加载完成后 onPageFinished 会再应用一次，所以这里先问一句有没有文档。
            lastInsetsCss = String.format(
                Locale.US,
                "(function(){var d=document.documentElement;if(!d||!d.style)return;" +
                    "d.style.setProperty('--android-sat','%.1fpx');" +
                    "d.style.setProperty('--android-sab','%.1fpx');" +
                    "d.style.setProperty('--android-sal','%.1fpx');" +
                    "d.style.setProperty('--android-sar','%.1fpx');" +
                    "})()",
                top,
                bottom,
                left,
                right,
            )
            evaluateJavascript(lastInsetsCss, null)
            insets
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val callback = OnBackInvokedCallback { handleBackNavigation() }
            backInvokedCallback = callback
            onBackInvokedDispatcher.registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                callback,
            )
        }

        webView.loadUrl("${server.origin}/index.html")
    }

    override fun onResume() {
        super.onResume()
        val pending = pendingInstallApk
        val updater = mobileUpdater
        if (pending != null && updater != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && packageManager.canRequestPackageInstalls()) {
            pendingInstallApk = null
            Thread({
                try {
                    val verified = updater.verifiedReadyFile()
                    if (verified != null && verified.canonicalPath == pending.canonicalPath) {
                        runOnUiThread {
                            if (!isFinishing && !isDestroyed) {
                                launchSystemInstaller(verified)
                            }
                        }
                    }
                } catch (_: Exception) {
                    // A stale update file must never terminate the app.
                }
            }, "lumi-install-resume").apply {
                isDaemon = true
                start()
            }
        }
    }

    override fun onDestroy() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            (backInvokedCallback as? OnBackInvokedCallback)?.let {
                onBackInvokedDispatcher.unregisterOnBackInvokedCallback(it)
            }
            backInvokedCallback = null
        }
        exitToast?.cancel()
        exitToast = null
        networkCallback?.let { callback ->
            runCatching { getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(callback) }
        }
        networkCallback = null
        pendingInstallApk = null
        proxyServer?.stop()
        proxyServer = null
        mobileUpdater = null
        if (::webView.isInitialized) {
            webView.destroy()
        }
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        handleBackNavigation()
    }

    private fun handleBackNavigation() {
        if (isFinishing || isDestroyed) return
        if (customView != null) {
            lastBackExitPromptMs = 0L
            hideCustomView()
            return
        }
        if (!::webView.isInitialized) {
            confirmBackExit()
            return
        }
        if (backInFlight) return
        backInFlight = true
        try {
            webView.evaluateJavascript(
                "(function(){try{if(typeof window.__lumiHandleBack==='function'){var r=window.__lumiHandleBack();if(r==='handled'||r==='back'||r==='exit')return r;}var h=location.hash||'';if(h&&h!=='#/'&&h!=='#'){history.back();return 'back';}return 'exit';}catch(e){return 'exit';}})()",
            ) { result ->
                backInFlight = false
                if (isFinishing || isDestroyed) return@evaluateJavascript
                if (result == "\"handled\"" || result == "\"back\"") {
                    lastBackExitPromptMs = 0L
                    return@evaluateJavascript
                }
                confirmBackExit()
            }
        } catch (_: Exception) {
            backInFlight = false
            confirmBackExit()
        }
    }

    private fun confirmBackExit() {
        val now = SystemClock.elapsedRealtime()
        if (now - lastBackExitPromptMs <= BACK_EXIT_WINDOW_MS) {
            exitToast?.cancel()
            exitToast = null
            finish()
            return
        }
        lastBackExitPromptMs = now
        exitToast?.cancel()
        exitToast = Toast.makeText(this, "再按一次返回退出", Toast.LENGTH_SHORT).also { it.show() }
    }

    private fun evaluateJavascript(script: String, callback: ((String?) -> Unit)?) {
        try {
            if (!::webView.isInitialized || isFinishing || isDestroyed) return
            webView.evaluateJavascript(script) { value -> callback?.invoke(value) }
        } catch (_: Exception) {
            // The WebView can be torn down between the check and the call.
        }
    }

    private fun isPhone(): Boolean = resources.configuration.smallestScreenWidthDp < 600

    @Suppress("DEPRECATION")
    private fun discoverReceivers(dlna: Dlna): List<DlnaDevice> {
        val connectivity = getSystemService(ConnectivityManager::class.java) ?: return emptyList()
        val links = connectivity.allNetworks.flatMap { network ->
            val capabilities = connectivity.getNetworkCapabilities(network) ?: return@flatMap emptyList()
            if (!capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
                !capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) return@flatMap emptyList()
            connectivity.getLinkProperties(network)?.linkAddresses.orEmpty().mapNotNull { link ->
                (link.address as? Inet4Address)?.let { CastLink(it, link.prefixLength, network.socketFactory, network::bindSocket) }
            }
        }.distinctBy { it.address }
        if (links.isEmpty()) return emptyList()
        val lock = applicationContext.getSystemService(WifiManager::class.java)?.createMulticastLock("lumi-cast")
        lock?.acquire()
        return try {
            links.flatMap { link -> runCatching { dlna.discover(link) }.getOrDefault(emptyList()) }.distinctBy { it.id }
        } finally {
            lock?.release()
        }
    }

    private fun configureEdgeToEdge() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = false
        controller.isAppearanceLightNavigationBars = false
    }

    private fun createWebView(server: LocalProxyServer): WebView = WebView(this).apply {
        setBackgroundColor(Color.parseColor("#0E0D0B"))
        overScrollMode = View.OVER_SCROLL_NEVER
        settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            allowFileAccess = false
            allowContentAccess = false
            builtInZoomControls = false
            displayZoomControls = false
            useWideViewPort = true
            loadWithOverviewMode = true
            textZoom = 100
        }
        webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return false
                val host = uri.host ?: ""
                if (host == "127.0.0.1" || host == "localhost") return false
                val scheme = uri.scheme?.lowercase(Locale.US) ?: ""
                if (scheme == "http" || scheme == "https") {
                    openExternalUrl(uri.toString())
                    return true
                }
                return false
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                if (lastInsetsCss.isNotEmpty()) {
                    this@MainActivity.evaluateJavascript(lastInsetsCss, null)
                }
            }
        }
        webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                // Only warnings and errors: the renderer chats constantly and the 800-line buffer
                // is meant to hold the network story, not playback chatter.
                val level = message.messageLevel()
                if (level == ConsoleMessage.MessageLevel.ERROR || level == ConsoleMessage.MessageLevel.WARNING) {
                    val where = "${message.sourceId()}:${message.lineNumber()}"
                    DiagLog.w("[js/${if (level == ConsoleMessage.MessageLevel.ERROR) "E" else "W"}] ${message.message()} ($where)")
                }
                return false
            }

            override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
                if (view == null) return
                customView?.let { rootLayout.removeView(it) }
                customView = view
                customViewCallback = callback
                rootLayout.addView(
                    view,
                    FrameLayout.LayoutParams(
                        FrameLayout.LayoutParams.MATCH_PARENT,
                        FrameLayout.LayoutParams.MATCH_PARENT,
                    ),
                )
                updateFullscreenMode()
            }

            override fun onHideCustomView() = hideCustomView()
        }
    }

    private fun hideCustomView() {
        val view = customView ?: return
        val callback = customViewCallback
        customView = null
        customViewCallback = null
        rootLayout.removeView(view)
        updateFullscreenMode()
        callback?.onCustomViewHidden()
    }

    private fun handleNativeAction(action: NativeAction) {
        when (action.name) {
            "fullscreen" -> {
                webFullscreen = action.payload.get("enabled")?.asBoolean ?: false
                webFullscreenOrientation = if (webFullscreen) action.payload.get("orientation")?.asString else null
                updateFullscreenMode()
            }
            "open-url" -> {
                val url = action.payload.get("url")?.asString ?: return
                if (LocalProxyServer.isHttpUrl(url)) {
                    openExternalUrl(url)
                }
            }
            "copy-logs" -> copyDiagnostics()
        }
    }

    /**
     * Copies the network log to the clipboard.
     *
     * A phone in the user's hand cannot run adb, so this is the only way a cellular-only failure
     * leaves the device with evidence: DNS answers, which family was tried first, and the exact
     * address a connection gave up on.
     */
    private fun copyDiagnostics() {
        val text = try {
            DiagLog.snapshot(limit = DIAGNOSTIC_LINES)
        } catch (error: Exception) {
            "读取诊断日志失败: ${error.javaClass.simpleName}: ${error.message}"
        }
        try {
            val clipboard = getSystemService(ClipboardManager::class.java)
            clipboard?.setPrimaryClip(ClipData.newPlainText("LumiTV 诊断日志", text))
            val lines = text.lineSequence().count { it.startsWith("[") }
            Toast.makeText(this, "诊断日志已复制（$lines 条，去粘贴即可）", Toast.LENGTH_LONG).show()
        } catch (error: Exception) {
            Toast.makeText(this, "复制失败: ${error.javaClass.simpleName}", Toast.LENGTH_LONG).show()
        }
    }

    /**
     * Watches the default link so a Wi-Fi to cellular switch does not leave dead sockets behind.
     * The report the user is chasing is exactly that transition, so it gets a log line too.
     */
    private fun watchNetwork() {
        val connectivity = getSystemService(ConnectivityManager::class.java) ?: return
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: android.net.Network) {
                val transport = describeNetwork()
                DiagLog.i("[net] available: $transport")
                proxyServer?.onNetworkChanged(transport)
            }

            override fun onLost(network: android.net.Network) {
                DiagLog.w("[net] lost: $network")
            }
        }
        networkCallback = callback
        runCatching { connectivity.registerDefaultNetworkCallback(callback) }
    }

    /**
     * Transport as the OS sees it. The user's Mac and phone can reach the same source over Wi-Fi
     * while the phone cannot over cellular, so the dump has to say which link was in use — and
     * whether a VPN or a private resolver was in the way.
     */
    @Suppress("DEPRECATION")
    private fun describeNetwork(): String = try {
        val connectivity = getSystemService(ConnectivityManager::class.java)
        val network = connectivity?.activeNetwork
        val caps = network?.let { connectivity.getNetworkCapabilities(it) }
        if (caps == null) {
            "无网络"
        } else {
            val transport = when {
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "Wi-Fi"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "蜂窝"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "有线"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "VPN"
                else -> "其他"
            }
            val validated = if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) "已验证" else "未验证"
            val vpnUp = runCatching {
                connectivity.allNetworks.any { candidate ->
                    connectivity.getNetworkCapabilities(candidate)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
                }
            }.getOrDefault(false)
            val dns = runCatching {
                connectivity.getLinkProperties(network)?.dnsServers.orEmpty()
                    .joinToString(",") { it.hostAddress ?: "" }
            }.getOrDefault("")
            buildString {
                append(transport).append('（').append(validated).append('）')
                if (vpnUp) append(" · VPN 在用")
                if (dns.isNotEmpty()) append(" · DNS ").append(dns)
            }
        }
    } catch (_: Exception) {
        "无法读取网络状态"
    }

    private fun updateFullscreenMode() {
        val enabled = webFullscreen || customView != null
        val previousOrientation = orientationBeforeFullscreen
        val controller = WindowInsetsControllerCompat(window, window.decorView)

        if (enabled && previousOrientation == null) {
            orientationBeforeFullscreen = requestedOrientation
            controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else if (!enabled && previousOrientation != null) {
            orientationBeforeFullscreen = null
            requestedOrientation = previousOrientation
            controller.show(WindowInsetsCompat.Type.systemBars())
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            webFullscreenOrientation = null
            return
        }
        if (!enabled) return

        // 全屏默认横屏（和主播放器一样）。红果竖屏短剧会带 orientation=portrait，
        // 这时锁到竖屏，退出时再还原进入全屏前拿到的方向。
        val target = when (if (webFullscreen) webFullscreenOrientation else null) {
            "portrait" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT
            "landscape" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            else -> ActivityInfo.SCREEN_ORIENTATION_USER_LANDSCAPE
        }
        if (requestedOrientation != target) requestedOrientation = target
    }

    private fun openExternalUrl(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (_: Exception) {
            // No browser installed
        }
    }

    private fun requestInstallApkSync(apk: File): String {
        if (isFinishing || isDestroyed) return "failed"
        val result = AtomicReference("failed")
        val latch = CountDownLatch(1)
        runOnUiThread {
            try {
                result.set(installApkOnMainThread(apk))
            } finally {
                latch.countDown()
            }
        }
        latch.await(5, TimeUnit.SECONDS)
        return result.get()
    }

    private fun installApkOnMainThread(apk: File): String {
        if (!apk.isFile) return "failed"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
            pendingInstallApk = apk
            val opened = try {
                val intent = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:$packageName"),
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                startActivity(intent)
                true
            } catch (_: Exception) {
                false
            }
            if (opened) return "permission"
            pendingInstallApk = null
        }
        return if (launchSystemInstaller(apk)) "launched" else "failed"
    }

    private fun launchSystemInstaller(apk: File): Boolean = try {
        val uri = FileProvider.getUriForFile(this, "$packageName.updates", apk)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            clipData = ClipData.newRawUri(apk.name, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        startActivity(intent)
        true
    } catch (_: Exception) {
        false
    }

    private fun readWebAsset(relPath: String): ByteArray? = try {
        assets.open("web/$relPath").use { it.readBytes() }
    } catch (_: Exception) {
        null
    }

    private fun readAppVersion(): String = try {
        @Suppress("DEPRECATION")
        packageManager.getPackageInfo(packageName, 0).versionName ?: "1.2.3"
    } catch (_: Exception) {
        "1.2.3"
    }

    companion object {
        private const val BACK_EXIT_WINDOW_MS = 2000L

        /** Lines copied to the clipboard. Long enough to cover a source sweep, short enough to paste. */
        private const val DIAGNOSTIC_LINES = 150
    }
}
