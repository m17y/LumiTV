package app.lumi.tv

import android.app.Application
import android.content.Context
import android.content.pm.ApplicationInfo
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.system.Os
import android.util.Log
import android.webkit.WebView
import app.lumi.tv.data.DoubanDataSource
import app.lumi.tv.data.TitleSearchIndex
import app.lumi.tv.hongguo.HongguoService
import app.lumi.tv.image.ImageLoader
import app.lumi.tv.net.AddressFamily
import app.lumi.tv.net.PublicNetwork
import app.lumi.tv.net.TlsCompat
import app.lumi.tv.playback.PlaybackService
import app.lumi.tv.playback.RuleCalibration
import app.lumi.tv.playback.RuleCalibrationLoader
import app.lumi.tv.playback.RemoteSourceRules
import app.lumi.tv.playback.WarmMediaCache
import app.lumi.tv.state.SourceHealthStore
import app.lumi.tv.state.UserStore
import app.lumi.tv.state.UserStateWriter
import app.lumi.tv.model.StateAction
import app.lumi.tv.tvbox.BuiltinLiveSources
import app.lumi.tv.tvbox.TVBOX_PLUGIN_PROCESS
import app.lumi.tv.tvbox.TvBoxManager
import app.lumi.tv.ui.PlaybackPreferences
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import java.io.File

class LumiTvApp : Application() {
    lateinit var userStore: UserStore
        private set
    lateinit var userWriter: UserStateWriter
        private set
    lateinit var douban: DoubanDataSource
        private set
    lateinit var warmCache: WarmMediaCache
        private set
    lateinit var playback: PlaybackService
        private set
    var sourceHealth: SourceHealthStore? = null
        private set
    var ruleCalibration: RuleCalibration? = null
        private set
    lateinit var images: ImageLoader
        private set
    lateinit var tvBox: TvBoxManager
        private set
    lateinit var hongguo: HongguoService
        private set

    val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    override fun onCreate() {
        super.onCreate()
        // Prevent Go c-shared spider proxy libs (soproxy/libwexproxy) from crashing Android ART threads with SIGURG / sigaltstack fatal errors.
        runCatching { Os.setenv("GODEBUG", "asyncpreemptoff=1", false) }
        TlsCompat.installAsync(this)
        // Decides IPv6-first vs IPv4-first before the first catalogue request needs an answer.
        AddressFamily.warm(this)

        val process = if (Build.VERSION.SDK_INT >= 28) getProcessName() else {
            runCatching { File("/proc/self/cmdline").readText().substringBefore('\u0000') }.getOrNull()
        }
        if (process == packageName + TVBOX_PLUGIN_PROCESS) return

        WebView.setWebContentsDebuggingEnabled(applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0)

        val metaDir = File(filesDir, "cache").apply { mkdirs() }
        userStore = UserStore(File(filesDir, "user-state.json"))
        userWriter = UserStateWriter(userStore, appScope, onCommitted = { action, _ ->
            if (action is StateAction.UpdateSettings) PlaybackPreferences.defaultsSaved(action)
        })
        douban = DoubanDataSource(cacheDir = metaDir, titleIndex = {
            val dictionary = assets.open("search-initials.json").bufferedReader(Charsets.UTF_8).use { it.readText() }
            val titles = assets.open("search-titles.tsv").bufferedReader(Charsets.UTF_8).use { it.readText() }
            TitleSearchIndex(dictionary, titles)
        }, onSearchDiagnostic = { event -> Log.i("LumiTV", "[search] $event") }) { w ->
            Log.w("LumiTV", "[douban] ${w.operation}: ${w.code} (${w.message})")
        }
        val sourceRules = RemoteSourceRules(appScope, File(filesDir, "default-sources-v1.json"),
            report = { Log.i("LumiTV", "[rules] $it") },
            bundled = { assets.open("play-sources.json").bufferedReader(Charsets.UTF_8).use { it.readText() } },
            overrideFile = File(filesDir, "play-sources.json"),
            updated = { if (::playback.isInitialized) playback.invalidateCaches() })
        warmCache = WarmMediaCache { src, res ->
            if (res.removedSegments > 0 || res.reason !in setOf("clean-or-unverified")) {
                Log.i("LumiTV", "[ad] $src: ${res.reason} (-${res.removedSegments} segs, ${res.removedSeconds}s, ${res.evidence})")
            }
        }
        ruleCalibration = RuleCalibrationLoader.load(assets)
        sourceHealth = ruleCalibration?.let { calibration ->
            SourceHealthStore(
                File(filesDir, "source-health-v1.json"),
                calibration.health,
                calibration.budget,
                onWriteFailure = { message -> Log.w("LumiTV", "[health] $message") },
            )
        }
        tvBox = TvBoxManager(this, filesDir, appScope) {
            runBlocking { sourceRules.load().sources.filter { it.enabled }.map { it.name } }
        }
        playback = PlaybackService(
            sourceRules::load,
            warmCache,
            health = sourceHealth,
            alignment = ruleCalibration?.alignment,
            customRoutes = tvBox,
        ) { src, reason, ms ->
            Log.i("LumiTV", "[source] $src (${ms}ms): $reason")
        }
        tvBox.onActiveRouteChanged = { playback.invalidateCaches() }
        // A fresh install has no live source at all, and the live tab only exists while one does.
        // Seeding runs off the main thread and the tab appears on its own once the first list lands.
        appScope.launch(Dispatchers.IO) {
            runCatching { seedBuiltinLiveSources() }.onFailure {
                Log.i("LumiTV", "[live] 内置直播源播种失败：${it.message}")
            }
        }
        images = ImageLoader(this)
        hongguo = HongguoService(this) { userStore.get().settings.hongguoExperimental }
        watchPhoneManagementNetwork()
    }

    private fun seedBuiltinLiveSources() {
        BuiltinLiveSources(
            store = tvBox.liveStore,
            markerFile = File(filesDir, "builtin-live-sources.json"),
            bundled = { assets.open("live-sources.json").bufferedReader(Charsets.UTF_8).use { it.readText() } },
            download = { url -> PublicNetwork.getText(url).first },
            importSource = { name, url -> tvBox.importLiveBlocking(name, url) },
            report = { Log.i("LumiTV", "[live] $it") },
        ).seed()
    }

    private fun watchPhoneManagementNetwork() {
        fun refresh() { appScope.launch(Dispatchers.IO) { tvBox.startPhoneManagement() } }

        val connectivity = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        val request = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .addTransportType(NetworkCapabilities.TRANSPORT_ETHERNET)
            .build()
        runCatching {
            connectivity?.registerNetworkCallback(request, object : ConnectivityManager.NetworkCallback() {
                override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) = refresh()
                override fun onLost(network: Network) = refresh()
            })
        }.onFailure { Log.w("LumiTV", "无法监听局域网变化", it) }
        refresh()
    }

    fun flushAll() {
        appScope.launch(Dispatchers.IO) {
            douban.flush()
            sourceHealth?.flush()
        }
    }
}
