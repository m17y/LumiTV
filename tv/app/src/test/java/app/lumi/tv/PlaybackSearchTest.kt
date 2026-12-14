package app.lumi.tv

import app.lumi.tv.model.Copy
import app.lumi.tv.model.Json
import app.lumi.tv.model.MediaItem
import app.lumi.tv.model.MediaType
import app.lumi.tv.model.Rules
import app.lumi.tv.playback.CatalogueFetcher
import app.lumi.tv.playback.DefaultSourcesUnavailable
import app.lumi.tv.playback.PlaybackService
import app.lumi.tv.playback.repositorySourceRules
import app.lumi.tv.playback.WarmMediaCache
import app.lumi.tv.tvbox.CustomRouteResolver
import app.lumi.tv.tvbox.TvBoxConfig
import app.lumi.tv.tvbox.TvBoxSite
import app.lumi.tv.tvbox.TvBoxVod
import kotlinx.coroutines.delay
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URI
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class PlaybackSearchTest {
    private val item = MediaItem("test-missing", "Test work", MediaType.TV, emptyList(), year = 2023)
    private val rules = repositorySourceRules().let { it.copy(sources = it.sources.filter { s -> s.enabled }.take(2)) }

    private fun found(id: String, episodes: String = "第1集\$https://cdn.example.com/1.m3u8") = Json.stringify(mapOf(
        "list" to listOf(mapOf(
            "vod_id" to id, "vod_name" to item.title, "vod_year" to "2023", "type_name" to "电视剧",
            "vod_play_from" to "hls", "vod_play_url" to episodes,
        )), "pagecount" to 1,
    ))

    private fun service(fetch: CatalogueFetcher) = PlaybackService(
        { rules }, WarmMediaCache(), fetch, searchGraceMs = 40L, requeryDelayMs = 10L,
    )

    private suspend fun errorOf(block: suspend () -> Unit): Throwable = try {
        block()
        throw AssertionError("Expected a source verdict")
    } catch (error: IllegalStateException) {
        error
    }

    @Test
    fun `TVBox searches a playable station after the first sixteen entries`() = runBlocking {
        val sites = (1..24).map { number -> TvBoxSite("station-$number", "Station $number", 3, "csp_Station$number") }
        val asked = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = false
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = sites)
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> {
                asked.add(site.key)
                return if (site == sites.last()) listOf(TvBoxVod("1", item.title, year = "2023", typeName = "电视剧",
                    playFrom = "播放", playUrl = "1\$https://media.example.org/1.m3u8", siteKey = site.key)) else emptyList()
            }
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val playback = PlaybackService({ rules }, WarmMediaCache(), searchGraceMs = 10L, customRoutes = routes)
        assertEquals(item.id, withTimeout(2_000L) { playback.prepareItem(item, 1) }.id)
        assertEquals("tvbox:station-24", playback.sources(item, 1).list.single().key)
        assertEquals(sites.map { it.key }.toSet(), asked)
    }

    @Test
    fun `verified TVBox series catalogue takes precedence over weak cloud file titles`() = runBlocking {
        val cloud = TvBoxSite("cloud", "Cloud", 3, "csp_Cloud")
        val verified = TvBoxSite("verified", "Verified", 3, "csp_Verified")
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = false
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = listOf(cloud, verified))
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> {
                if (site == verified) Thread.sleep(100L)
                return listOf(
                if (site == cloud) TvBoxVod("cloud", item.title, playFrom = "云盘", siteKey = site.key,
                    playUrl = (1..69).joinToString("#") { "云盘文件 $it\$https://media.example.org/cloud/$it.mp4" })
                else TvBoxVod("series", item.title, year = "2023", typeName = "电视剧", playFrom = "播放", siteKey = site.key,
                    playUrl = (1..30).joinToString("#") { "第${it}集\$https://media.example.org/series/$it.m3u8" }),
                )
            }
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val playback = PlaybackService({ rules }, WarmMediaCache(), searchGraceMs = 10L, customRoutes = routes)
        val catalogue = withTimeout(2_000L) { playback.availability(item) }
        assertEquals(30, catalogue.episodes)
        assertEquals(null, catalogue.episodeTitles)
    }

    @Test
    fun `confirmed empty catalogues reject admission without fabricating episodes`() = runBlocking {
        val playback = service { _, _ -> "{\"list\":[],\"pagecount\":1}" }
        assertEquals(Copy.Extra.SOURCE_UNAVAILABLE, errorOf { playback.prepareItem(item, 1) }.message)
        assertEquals(null, playback.knownAvailability(item.id))
    }

    @Test
    fun `a catalogue with only episode one rejects episode two before player entry`() = runBlocking {
        val playback = service { _, _ -> found("1") }
        assertEquals(item.id, playback.prepareItem(item, 1).id)
        assertEquals(Copy.Extra.NO_EPISODE, errorOf { playback.prepareItem(item, 2) }.message)
    }

    @Test
    fun `partial imported catalogue retains the download failure and can retry the missing episode`() = runBlocking {
        val finishDownload = CompletableDeferred<Unit>()
        val rulesError = DefaultSourcesUnavailable()
        val loads = AtomicInteger()
        val now = AtomicLong(System.currentTimeMillis())
        val site = TvBoxSite(key = "cms", name = "CMS", type = 1, api = "https://cms.example.org/vod", vodOnly = true)
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = true
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = site.api, sites = listOf(site), vodOnly = true)
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean) = listOf(
                TvBoxVod(id = "1", name = item.title, year = "2023", typeName = "电视剧", playFrom = "hls",
                    playUrl = "第1集\$https://media.example.org/1.m3u8", siteKey = site.key),
            )
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("CMS uses direct media")
        }
        val playback = PlaybackService(
            loadDefaultRules = {
                if (loads.incrementAndGet() == 1) {
                    finishDownload.await()
                    throw rulesError
                }
                rules
            },
            warmCache = WarmMediaCache(),
            catalogueFetcher = CatalogueFetcher { _, _ -> found("2", "第1集\$https://cdn.example.com/1.m3u8#第2集\$https://cdn.example.com/2.m3u8") },
            searchGraceMs = 20L,
            catalogueClock = now::get,
            customRoutes = routes,
        )
        try {
            withTimeout(1500L) { assertEquals("tvbox:cms", playback.sources(item, 1).list.single().key) }
        } finally {
            finishDownload.complete(Unit)
        }
        assertTrue(runCatching { playback.prepareItem(item, 2, resume = true) }.exceptionOrNull() is DefaultSourcesUnavailable)
        assertTrue(runCatching { playback.sources(item, 2) }.exceptionOrNull() is DefaultSourcesUnavailable)
        assertTrue(runCatching { playback.resolve(item, 2) }.exceptionOrNull() is DefaultSourcesUnavailable)
        assertEquals(item.id, playback.prepareItem(item, 1).id)
        assertEquals(1, loads.get())

        now.addAndGet(5_001L)
        val prepared = playback.prepareItem(item, 2, resume = true)
        assertEquals(2, Rules.episodeToPlay(prepared, 2))
        assertTrue(playback.sources(item, 2).list.isNotEmpty())
        assertEquals(2, loads.get())
    }

    @Test
    fun `sparse lines expose only real episodes and resume past a missing history entry`() = runBlocking {
        val first = URI(rules.sources.first().api).host
        val playback = service { url, _ ->
            val number = if (URI(url).host == first) 3 else 103
            found("1", "第${number}集\$https://cdn.example.com/$number.m3u8")
        }
        val prepared = playback.prepareItem(item, 1, resume = true)
        assertEquals(listOf(3, 103), prepared.episodeNumbers)
        assertEquals(3, Rules.episodeToPlay(prepared, 1))
        assertEquals(103, Rules.nextEpisode(prepared, 3))
        assertEquals(Copy.Extra.NO_EPISODE, errorOf { playback.prepareItem(item, 4) }.message)
    }

    @Test
    fun `resume waits for the preferred episode in a late source before falling forward`() = runBlocking {
        val slow = URI(rules.sources.last().api).host
        val release = CompletableDeferred<Unit>()
        val playback = service { url, _ ->
            if (URI(url).host == slow) {
                release.await()
                found("2", "第2集\$https://cdn.example.com/2.m3u8")
            } else found("1", "第1集\$https://cdn.example.com/1.m3u8#第3集\$https://cdn.example.com/3.m3u8")
        }
        assertEquals(listOf(1, 3), playback.availability(item).episodeNumbers)
        val pending = async(start = CoroutineStart.UNDISPATCHED) { playback.prepareItem(item, 2, resume = true) }
        release.complete(Unit)
        val prepared = withTimeout(2000L) { pending.await() }
        assertEquals(listOf(1, 2, 3), Rules.playableEpisodes(prepared))
        assertEquals(2, Rules.episodeToPlay(prepared, 2))
    }

    @Test
    fun `recent failed catalogue is retryable and never cached as absence`() = runBlocking {
        val failingHost = URI(rules.sources.last().api).host
        val calls = AtomicInteger()
        val playback = service { url, _ ->
            calls.incrementAndGet()
            if (URI(url).host == failingHost) throw IllegalStateException("connection timed out")
            "{\"list\":[],\"pagecount\":1}"
        }
        assertEquals(Copy.Extra.UNAVAILABLE, errorOf { playback.prepareItem(item, 1) }.message)
        val firstCalls = calls.get()
        assertEquals(Copy.Extra.UNAVAILABLE, errorOf { playback.prepareItem(item, 1) }.message)
        assertTrue("Failure must cause another lookup", calls.get() > firstCalls)
    }

    @Test
    fun `first playable answer returns without waiting for slow catalogue`() = runBlocking {
        val slowHost = URI(rules.sources.last().api).host
        val playback = service { url, _ ->
            if (URI(url).host == slowHost) {
                delay(650L)
                found("slow")
            } else {
                delay(15L)
                found("fast")
            }
        }
        val started = System.nanoTime()
        playback.prepareItem(item, 1)
        val elapsedMs = (System.nanoTime() - started) / 1_000_000L
        assertTrue("Playable answer waited ${elapsedMs}ms for a slow catalogue", elapsedMs < 400L)
    }

    @Test
    fun `late catalogue source is kept after the early answer is cached`() = runBlocking {
        val slowHost = URI(rules.sources.last().api).host
        val playback = service { url, _ ->
            if (URI(url).host == slowHost) delay(650L) else delay(15L)
            found(if (URI(url).host == slowHost) "slow" else "fast")
        }
        playback.prepareItem(item, 1)
        delay(750L)
        assertEquals("Late source must be present in the cache", 2, playback.sources(item, 1).list.size)
    }

    @Test
    fun `last bundled fallback starts while the other catalogues are waiting`() = runBlocking {
        val allRules = repositorySourceRules().let { it.copy(sources = it.sources.filter { source -> source.enabled }) }
        // 片源清单会变，这里只要求「最后一个」之外还够排满并发窗口。
        assertTrue("需要至少九条内建片源", allRules.sources.size >= 9)
        val waiting = List(minOf(8, allRules.sources.size - 1)) { CompletableDeferred<Unit>() }
        val release = CompletableDeferred<Unit>()
        val fallbackStarted = CompletableDeferred<Unit>()
        val lastHost = URI(allRules.sources.last().api).host
        val answer = found("last-fallback")
        val playback = PlaybackService({ allRules }, WarmMediaCache(), CatalogueFetcher { url, _ ->
            if (URI(url).host == lastHost) {
                fallbackStarted.complete(Unit)
                answer
            } else {
                val index = allRules.sources.indexOfFirst { URI(it.api).host == URI(url).host }
                if (index in waiting.indices) waiting[index].complete(Unit)
                release.await()
                "{\"list\":[],\"pagecount\":1}"
            }
        }, searchGraceMs = 30L, requeryDelayMs = 10L)

        val lookup = async(start = CoroutineStart.UNDISPATCHED) { playback.prepareItem(item, 1) }
        for (started in waiting) withTimeout(1_000L) { started.await() }
        withTimeout(500L) { fallbackStarted.await() }
        release.complete(Unit)
        assertEquals(item.id, withTimeout(1_000L) { lookup.await() }.id)
    }

    @Test
    fun `cancelling one screen does not cancel a shared playback admission`() = runBlocking {
        val asked = CompletableDeferred<Unit>()
        val answer = CompletableDeferred<Unit>()
        val calls = AtomicInteger()
        val playback = service { _, _ ->
            calls.incrementAndGet()
            asked.complete(Unit)
            answer.await()
            found("1")
        }
        val first = async { playback.prepareItem(item, 1) }
        asked.await()
        val second = async { playback.prepareItem(item, 1) }
        delay(15L)
        first.cancelAndJoin()
        answer.complete(Unit)
        assertEquals(item.id, withTimeout(800L) { second.await() }.id)
        assertEquals("Screens share one request per enabled source", 2, calls.get())
    }

    @Test
    fun `cancelling a preload does not cancel an active resolver awaiting it`() = runBlocking {
        val asked = CompletableDeferred<Unit>()
        val answer = CompletableDeferred<Unit>()
        val playback = service { _, _ ->
            asked.complete(Unit)
            answer.await()
            "{\"list\":[],\"pagecount\":1}"
        }
        val preload = async { playback.resolve(item, 1) }
        asked.await()
        val active = async { runCatching { playback.resolve(item, 1) }.exceptionOrNull() }
        delay(20L)
        preload.cancelAndJoin()
        answer.complete(Unit)
        val result = withTimeout(1_000L) { active.await() }
        assertEquals("An active request must recover the cancelled shared resolution", Copy.Extra.NO_EPISODE, result?.message)
    }
}
