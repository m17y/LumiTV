package app.lumi.tv.hongguo

import android.content.Context
import android.net.Uri
import android.os.SystemClock
import app.lumi.tv.model.Json
import app.lumi.tv.model.Quality
import app.lumi.tv.net.PublicNetwork
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.security.MessageDigest

/**
 * TV 的红果取数：网页版的目录 / 详情 / 试看（不需要签名），以及实验开关下的全集分集和取流解密
 * （same 流程 as src/mobile/hongguo-experimental.ts，wasm 跑在 HongguoWasmHost 的 WebView 里）。
 */
class HongguoService(private val context: Context, private val experimentalEnabled: () -> Boolean) {
    private val host = HongguoWasmHost(context)
    private val lock = Any()
    private val pages = HashMap<String, Pair<Long, HongguoList>>()
    private val details = HashMap<String, Pair<Long, HongguoDetail>>()
    private val episodeLists = HashMap<String, Pair<Long, List<HongguoEpisode>>>()
    private val inflight = HashMap<String, CompletableDeferred<HongguoPlayback>>()
    private val dir = File(context.cacheDir, "hongguo")

    private val siteHeaders = mapOf(
        "User-Agent" to MOBILE_UA,
        "Referer" to Hongguo.ORIGIN + "/",
    )

    suspend fun list(kind: String, page: Int): HongguoList = withContext(Dispatchers.IO) {
        val key = Hongguo.safeKind(kind) + ":" + page
        synchronized(lock) {
            pages[key]?.takeIf { SystemClock.elapsedRealtime() - it.first < TTL }?.let { return@withContext it.second }
        }
        val parsed = try { Hongguo.parseList(fetchText(Hongguo.listUrl(kind, page))) }
        catch (error: HongguoError) { throw error }
        catch (error: Exception) { throw HongguoError(error.message ?: "红果目录读取失败") }
        if (parsed.series.isEmpty()) throw HongguoError("红果这一页没有内容，稍后再试。")
        synchronized(lock) { pages[key] = SystemClock.elapsedRealtime() to parsed }
        parsed
    }

    suspend fun detail(seriesId: String): HongguoDetail = withContext(Dispatchers.IO) {
        if (!SERIES_ID.matches(seriesId)) throw HongguoError("红果剧集 ID 无效")
        synchronized(lock) {
            details[seriesId]?.takeIf { SystemClock.elapsedRealtime() - it.first < TTL }?.let { return@withContext it.second }
        }
        val parsed = try { Hongguo.parseDetail(fetchText(Hongguo.detailUrl(seriesId))) }
        catch (error: HongguoError) { throw error }
        catch (error: Exception) { throw HongguoError(error.message ?: "红果详情读取失败") }
        synchronized(lock) { details[seriesId] = SystemClock.elapsedRealtime() to parsed }
        parsed
    }

    /** 实验：全部分集（签名接口）。 */
    suspend fun episodes(seriesId: String): List<HongguoEpisode> = withContext(Dispatchers.IO) {
        if (!experimentalEnabled()) throw HongguoError("红果实验播放没有开启（设置 → 红果实验）。")
        if (!SERIES_ID.matches(seriesId)) throw HongguoError("红果剧集 ID 无效")
        synchronized(lock) {
            episodeLists[seriesId]?.takeIf { SystemClock.elapsedRealtime() - it.first < TTL }?.let { return@withContext it.second }
        }
        val items = ArrayList<Any?>()
        val seenCursors = HashSet<String>()
        var cursor: String? = null
        var page = 0
        while (page < 30) {
            val args = Json.stringify(listOf(seriesId, if (cursor == null) emptyMap<String, Any?>() else mapOf("cursor" to cursor)))
            val result = Json.row(Json.parse(host.call("listEpisodes", args)))
            items.addAll(Json.list(result["items"]))
            val hasMore = result["has_more"] == true
            val next = result["cursor"] as? String
            if (!hasMore || next.isNullOrEmpty() || !seenCursors.add(next)) break
            cursor = next
            page += 1
        }
        val seen = HashSet<Int>()
        val out = ArrayList<HongguoEpisode>()
        for (item in items) {
            val row = Json.row(item)
            val raw = (row["number"] as? Number)?.toDouble() ?: continue
            if (!raw.isFinite() || raw != raw.toInt().toDouble()) continue
            val number = raw.toInt()
            if (!seen.add(number)) continue
            val id = row["id"] as? String ?: continue
            val title = Json.text(row["title"])
            out.add(HongguoEpisode(number, id, title, row["playable"] != false))
        }
        if (out.isEmpty()) throw HongguoError("红果的分集没有读出来，稍后再试。")
        out.sortBy { it.number }
        synchronized(lock) { episodeLists[seriesId] = SystemClock.elapsedRealtime() to out }
        out
    }

    /** 实验：取一集的流、在本地解密、落盘，返回本机可播地址。同一集同时点两次只下一次。 */
    suspend fun play(seriesId: String, episode: Int, quality: Quality): HongguoPlayback = withContext(Dispatchers.IO) {
        if (!experimentalEnabled()) throw HongguoError("红果实验播放没有开启（设置 → 红果实验）。")
        if (episode < 1) throw HongguoError("没有这一集。")
        val list = episodes(seriesId)
        val target = list.firstOrNull { it.number == episode } ?: throw HongguoError("没有这一集。")
        if (!target.playable) throw HongguoError("这一集被红果禁播了。")
        val key = target.id + ":" + quality.label
        val wait = synchronized(lock) { inflight[key] }
        if (wait != null) return@withContext wait.await()
        val deferred = CompletableDeferred<HongguoPlayback>()
        synchronized(lock) { inflight[key] = deferred }
        try {
            val result = load(target, quality, key)
            deferred.complete(result)
            result
        } catch (error: Throwable) {
            deferred.completeExceptionally(error)
            throw error
        } finally {
            synchronized(lock) { inflight.remove(key) }
        }
    }

    private fun load(episode: HongguoEpisode, quality: Quality, key: String): HongguoPlayback {
        val hash = sha1(key)
        val file = File(dir, "$hash.mp4")
        val metaFile = File(dir, "$hash.json")
        if (file.exists() && file.length() > 0) {
            val meta = runCatching { Json.row(Json.parse(metaFile.readText(Charsets.UTF_8))) }.getOrDefault(emptyMap())
            return HongguoPlayback(
                url = Uri.fromFile(file).toString(),
                duration = (meta["duration"] as? Number)?.toDouble() ?: 0.0,
                definition = meta["definition"] as? String ?: "",
            )
        }
        val result = Json.row(Json.parse(host.call("resolvePlayback", Json.stringify(listOf(episode.id)))))
        val playback = Json.row(result["playback"])
        val streams = Json.list(playback["streams"]).map { Json.row(it) }
        val stream = Hongguo.pickStream(streams, quality) ?: throw HongguoError("红果这一集取不到流，稍后再试。")
        val url = stream["url"] as? String ?: throw HongguoError("红果这一集取不到流，稍后再试。")
        val isProtected = playback["protected"] == true
        val keyHex = Json.row(result["contentKey"])["key"] as? String
        if (isProtected && keyHex.isNullOrEmpty()) throw HongguoError("红果这一集取不到流，稍后再试。")
        val encrypted = download(url)
        val plain = if (isProtected) {
            try { HongguoCenc.decryptCencMp4(encrypted, keyHex!!) }
            catch (error: HongguoError) { throw error }
            catch (_: Exception) { throw HongguoError("这一集没解开：红果的加密格式变了，或者网络断了。") }
        } else encrypted
        dir.mkdirs()
        val tmp = File(dir, "$hash.tmp")
        tmp.writeBytes(plain)
        if (!tmp.renameTo(file)) { file.writeBytes(plain); tmp.delete() }
        val duration = (playback["duration_seconds"] as? Number)?.toDouble() ?: 0.0
        val definition = stream["definition"] as? String ?: ""
        runCatching { metaFile.writeText(Json.stringify(mapOf("duration" to duration, "definition" to definition))) }
        return HongguoPlayback(Uri.fromFile(file).toString(), duration, definition)
    }

    private fun download(url: String): ByteArray {
        val response = PublicNetwork.openPublic(
            url, headers = siteHeaders, connectTimeoutMs = 12_000, readTimeoutMs = 30_000,
            followRedirects = true,
        )
        try {
            if (response.statusCode != 200) throw HongguoError("红果这一集取不到流，稍后再试。")
            return PublicNetwork.readLimited(response.stream, response.contentLength, MAX_DOWNLOAD_BYTES)
        } finally { response.close() }
    }

    private fun fetchText(url: String): String {
        val reply = PublicNetwork.getText(url, siteHeaders, connectTimeoutMs = 10_000, readTimeoutMs = 15_000, limitBytes = 4 * 1024 * 1024)
        return reply.first
    }

    fun close() { host.close() }

    companion object {
        private const val TTL = 10 * 60 * 1000L
        private const val MAX_DOWNLOAD_BYTES = 400 * 1024 * 1024
        private val SERIES_ID = Regex("^\\d{6,}$")
        private const val MOBILE_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"
        private fun sha1(text: String): String = MessageDigest.getInstance("SHA-1").digest(text.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
    }
}
