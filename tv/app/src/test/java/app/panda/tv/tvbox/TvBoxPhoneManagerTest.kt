package app.panda.tv.tvbox

import app.panda.tv.model.Copy
import app.panda.tv.model.Json
import app.panda.tv.playback.CatalogueFetcher
import app.panda.tv.playback.MediaFetcher
import app.panda.tv.playback.PlaybackService
import app.panda.tv.playback.WarmMediaCache
import app.panda.tv.playback.admissionCatalogue
import app.panda.tv.playback.admissionMovie
import app.panda.tv.playback.admissionResponse
import app.panda.tv.playback.admissionRules
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.net.URI
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class TvBoxPhoneManagerTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun `fixed phone management lasts beyond temporary pairing and restarts`() {
        var elapsed = 0L
        val routes = TvBoxStore(File(tempFolder.root, "routes.json"))
        val clouds = CloudDriveStore(File(tempFolder.root, "cloud.json"))
        val keyFile = File(tempFolder.root, "phone-key")
        fun createServer(port: Int) = TvBoxLanServer(
            tvBoxStore = routes,
            cloudStore = clouds,
            onPushRoute = { _, _, _ -> error("Unexpected import") },
            lanAddress = { "127.0.0.1" },
            elapsedNanos = { elapsed },
            managementKeyFile = keyFile,
            managementPort = port,
        )

        val server = createServer(0)
        val firstAccess = try {
            val access = checkNotNull(server.startManagement())
            val phone = TvBoxPhoneFixture(access.pairingUrl)
            assertEquals(true, Json.parseObject(phone.get("/api/status"))["rememberPairing"])
            assertEquals(401, phone.request("/api/status", token = null).first)
            val cloudPairing = server.startPairing(CloudDriveProvider.QUARK)
            val cloud = TvBoxPhoneFixture(cloudPairing.url)
            assertEquals(false, Json.parseObject(cloud.get("/api/status"))["rememberPairing"])
            elapsed += TimeUnit.HOURS.toNanos(24)
            assertEquals(403, cloud.request("/api/status").first)
            server.closePairing(cloudPairing)
            assertEquals(200, phone.request("/api/status").first)
            access
        } finally {
            server.stop()
        }

        val restarted = createServer(URI(firstAccess.address).port)
        try {
            val access = checkNotNull(restarted.startManagement())
            assertEquals(firstAccess.address, access.address)
            assertEquals(firstAccess.pairingUrl, access.pairingUrl)
            val oldPhone = TvBoxPhoneFixture(firstAccess.pairingUrl)
            assertEquals(200, TvBoxPhoneFixture(access.address).request("/api/status", token = oldPhone.token).first)
            val reset = checkNotNull(restarted.resetManagementPairing())
            assertEquals(access.address, reset.address)
            assertEquals(401, oldPhone.request("/api/status").first)
            assertEquals(200, TvBoxPhoneFixture(reset.pairingUrl).request("/api/status").first)
        } finally {
            restarted.stop()
        }
    }

    @Test
    fun `phone switches replace cached playback and preserve enabled route precedence`() = runBlocking {
        val routeFile = File(tempFolder.root, "routes.json")
        val routes = TvBoxStore(routeFile)
        val first = routes.upsertRoute("第一条", "https://first.example.org/tvbox.json", activate = false)
        val second = routes.upsertRoute("第二条", "https://second.example.org/tvbox.json", activate = false)
        val builtInRequests = AtomicInteger()
        val blockDefault = AtomicBoolean()
        val defaultStarted = CompletableDeferred<Unit>()
        val finishDefault = CompletableDeferred<Unit>()
        val firstUnavailable = AtomicBoolean()
        val custom = object : CustomRouteResolver {
            override fun hasActiveRoute() = routes.get().enabledRoutes().isNotEmpty()
            override fun enabledRouteOrder() = routes.get().enabledRouteOrder
            override suspend fun loadActiveConfig() = TvBoxConfig("https://example.org/", sites = routes.get().enabledRoutes().map {
                TvBoxSite("${it.id}:catalogue", it.name, 1, it.url, vodOnly = true)
            })
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean) = listOf(TvBoxVod(
                id = "1", name = admissionMovie.title, year = "2023", typeName = "电影", siteKey = site.key,
                playFrom = "mp4", playUrl = "正片\$https://${URI(site.api).host}/video.mp4",
            ))
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String): TvBoxPlayResult = error("Unexpected spider")
        }
        val catalogue = admissionCatalogue()
        val media = object : MediaFetcher {
            override suspend fun text(url: String, headers: Map<String, String>): Pair<String, String> = error("Unexpected playlist")
            override suspend fun open(url: String, headers: Map<String, String>) =
                if (firstUnavailable.get() && URI(url).host == "first.example.org") error("Source unavailable") else admissionResponse(url).first
        }
        val playback = PlaybackService(
            { admissionRules(listOf("builtin")) }, WarmMediaCache(),
            CatalogueFetcher { url, timeout ->
                builtInRequests.incrementAndGet()
                if (blockDefault.get()) {
                    defaultStarted.complete(Unit)
                    finishDefault.await()
                }
                catalogue.getJson(url, timeout)
            },
            searchGraceMs = 20L, mediaFetcher = media, customRoutes = custom,
        )
        val unsubscribe = routes.subscribe { playback.invalidateCaches() }
        val server = TvBoxLanServer(
            tvBoxStore = routes,
            cloudStore = CloudDriveStore(File(tempFolder.root, "cloud.json")),
            onPushRoute = { _, _, _ -> error("Unexpected import") },
            lanAddress = { "127.0.0.1" },
        )
        val builtin: String? = null
        val firstKey = "tvbox:${first.id}:catalogue"
        val secondKey = "tvbox:${second.id}:catalogue"
        try {
            val phone = TvBoxPhoneFixture(server.startPairing().url)
            fun setEnabled(id: String?, enabled: Boolean) {
                phone.post("/api/route/enabled", Json.stringify(linkedMapOf("id" to id, "enabled" to enabled)))
            }
            suspend fun picked() = withTimeout(5000) { playback.resolve(admissionMovie, 1).sourceKey }

            assertEquals(400, phone.request("/api/route/enabled", """{"id":123,"enabled":false}""").first)
            setEnabled(first.id, true)
            setEnabled(second.id, true)
            assertEquals("builtin", picked())
            val before = builtInRequests.get()

            setEnabled(builtin, false)
            val resumed = playback.prepareItem(admissionMovie, 1, resume = true)
            assertEquals(firstKey, playback.resolve(resumed, 1).sourceKey)
            assertEquals(before, builtInRequests.get())

            setEnabled(builtin, true)
            assertEquals(listOf(first.id, second.id, null), TvBoxStore(routeFile).get().enabledRouteOrder)
            assertEquals(firstKey, picked())

            firstUnavailable.set(true)
            playback.invalidateCaches()
            assertEquals(secondKey, picked())
            setEnabled(first.id, false)
            assertTrue(playback.sources(admissionMovie, 1, complete = true).list.none { it.key == firstKey })

            setEnabled(second.id, false)
            setEnabled(builtin, false)
            val error = runCatching { playback.prepareItem(admissionMovie, 1) }.exceptionOrNull()
            assertEquals(Copy.Extra.NO_ENABLED_ROUTES, error?.message)

            setEnabled(builtin, true)
            setEnabled(second.id, true)
            blockDefault.set(true)
            val inFlight = async { picked() }
            try {
                withTimeout(3000) { defaultStarted.await() }
                setEnabled(builtin, false)
            } finally {
                finishDefault.complete(Unit)
            }
            assertEquals(secondKey, inFlight.await())
        } finally {
            unsubscribe()
            server.stop()
        }
    }

    @Test
    fun `phone console saves edits and manages independent route and live switches`() {
        val routesFile = File(tempFolder.root, "routes.json")
        val livesFile = File(tempFolder.root, "lives.json")
        val routes = TvBoxStore(routesFile)
        val lives = LiveSourceStore(livesFile)
        val children = listOf(TvBoxSubRoute("主仓", "https://example.org/main.json"),
            TvBoxSubRoute("备用仓", "https://example.org/backup.json"))
        val refreshed = mutableListOf<String>()
        val server = TvBoxLanServer(
            tvBoxStore = routes,
            liveStore = lives,
            cloudStore = CloudDriveStore(File(tempFolder.root, "cloud.json")),
            onPushRoute = { _, _, _ -> error("Phone management uses save") },
            onSaveRoute = { id, name, url, raw ->
                TvBoxImportResult(route = routes.upsertRoute(name, url, rawJson = raw, isMultiRepo = true,
                    subRoutes = children, activeSubRouteUrl = children.first().url, siteCount = 2,
                    routeId = id, activate = false))
            },
            onRouteDetail = { mapOf("sites" to listOf(mapOf("name" to "示例片源", "api" to "https://example.org/api"))) },
            onBuiltInSources = { listOf("内置一线", "内置二线") },
            onSelectChild = { id, url -> routes.selectRoute(id, url, activate = false); null },
            onRefreshRoute = { refreshed.add(it); null },
            onSaveLive = { id, name, url, raw -> lives.upsertSource(name, url, rawText = raw, sourceId = id,
                channelCount = 56, groupCount = 4) },
            onRefreshLive = { refreshed.add(it) },
            onDeleteRoute = { routes.deleteRoute(it) },
            onDeleteLive = { lives.deleteSource(it) },
            lanAddress = { "127.0.0.1" },
        )
        try {
            val phone = TvBoxPhoneFixture(server.startPairing().url)
            val saved = Json.parseObject(phone.post("/api/route/save", """{"name":"客厅点播","url":"https://example.org/multi.json"}"""))
            val routeId = Json.text(saved["id"])!!
            assertFalse(routes.get().routes.single().enabled)
            assertTrue(phone.get("/api/route/default-sources").contains("内置二线"))
            assertTrue(phone.get("/api/route/detail?id=$routeId").contains("示例片源"))
            phone.post("/api/route/enabled", """{"id":"$routeId","enabled":true}""")
            assertTrue(routes.get().builtInEnabled)
            phone.post("/api/route/enabled", """{"id":null,"enabled":false}""")
            assertEquals(listOf(routeId), routes.get().enabledRoutes().map { it.id })
            phone.post("/api/route/save", """{"id":"$routeId","name":"客厅点播新","url":"https://example.org/edited.json"}""")
            assertEquals(routeId, routes.get().routes.single().id)
            assertTrue(routes.get().routes.single().enabled)
            phone.post("/api/route/child", """{"id":"$routeId","url":"${children.last().url}"}""")
            assertEquals(children.last().url, TvBoxStore(routesFile).get().routes.single().activeSubRouteUrl)
            val before = routes.get()
            assertEquals(400, phone.request("/api/route/child", """{"id":"$routeId","url":"https://other.example/config.json"}""").first)
            assertEquals(before, routes.get())
            phone.post("/api/route/refresh", """{"id":"$routeId"}""")
            assertEquals(listOf(routeId), refreshed)
            assertEquals(400, phone.request("/api/route/enabled", """{"id":"$routeId"}""").first)

            val live = Json.parseObject(phone.post("/api/live/save", """{"name":"客厅直播","url":"","rawJson":"#EXTM3U"}"""))
            val liveId = Json.text(live["id"])!!
            assertTrue(phone.get("/api/live/detail?id=$liveId").contains("#EXTM3U"))
            phone.post("/api/live/enabled", """{"id":"$liveId","enabled":false}""")
            phone.post("/api/live/save", """{"id":"$liveId","name":"新直播源","url":"https://example.org/live.m3u"}""")
            val reloaded = LiveSourceStore(livesFile).get().sources.single()
            assertEquals(liveId, reloaded.id)
            assertFalse(reloaded.enabled)
            assertEquals(null, reloaded.rawText)
            phone.post("/api/live/refresh", """{"id":"$liveId"}""")
            assertEquals(listOf(routeId, liveId), refreshed)
            assertEquals(401, phone.request("/api/live/delete", """{"id":"$liveId"}""", token = "old-token").first)
            assertEquals(1, lives.get().sources.size)
            phone.post("/api/live/delete", """{"id":"$liveId"}""")
            phone.post("/api/route/delete", """{"id":"$routeId"}""")
            assertTrue(lives.get().sources.isEmpty())
            assertTrue(routes.get().routes.isEmpty())
        } finally {
            server.stop()
        }
    }
}
