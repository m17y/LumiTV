package app.lumi.tv.hongguo

import app.lumi.tv.model.Json
import app.lumi.tv.model.Quality
import java.net.URLEncoder

/**
 * 红果短剧（hongguoduanju.com）——官方网页版的数据：目录、简介和前几集试看。
 * 和 src/shared/hongguo.ts 是同一条解析规则，TV 端照着 Kotlin 重写。
 */
object Hongguo {
    const val ORIGIN = "https://hongguoduanju.com"
    val KINDS = listOf("real-drama" to "真人剧", "comic-drama" to "漫剧", "ai-drama" to "AI剧")

    fun kindName(key: String): String = KINDS.firstOrNull { it.first == key }?.second ?: KINDS[0].second
    fun safeKind(kind: String): String = KINDS.firstOrNull { it.first == kind }?.first ?: KINDS[0].first
    fun listUrl(kind: String, page: Int = 1): String =
        "$ORIGIN/category/" + safeKind(kind) + if (page > 1) "?page=$page" else ""
    fun detailUrl(seriesId: String): String =
        "$ORIGIN/detail?series_id=" + URLEncoder.encode(seriesId, "UTF-8")

    private val VIDEO_ID = Regex("^v1_[A-Za-z0-9_-]+$")
    fun previewUrl(videoId: String): String =
        if (VIDEO_ID.matches(videoId)) "$ORIGIN/video/public/$videoId/360p.mp4" else ""

    private fun objectOf(value: Any?): Map<String, Any?> = Json.row(value)
    private fun arrayOf(value: Any?): List<Any?> = Json.list(value)
    private fun textOf(value: Any?): String = when (value) {
        is String -> value
        is Number -> if (value is Double && value % 1.0 == 0.0) value.toLong().toString() else value.toString()
        else -> ""
    }
    private fun numberOf(value: Any?): Double = when (value) {
        is Number -> value.toDouble()
        is String -> value.trim().toDoubleOrNull() ?: 0.0
        is Boolean -> if (value) 1.0 else 0.0
        else -> 0.0
    }.let { if (it.isFinite()) it else 0.0 }

    /** 页面把数据塞在 window._ROUTER_DATA = {...} 里，后面还跟着别的脚本，得配对花括号整段抠出来。 */
    fun routerData(html: String): Map<String, Any?> {
        val marker = html.indexOf("_ROUTER_DATA")
        if (marker < 0) return emptyMap()
        val start = html.indexOf('{', marker)
        if (start < 0) return emptyMap()
        var depth = 0
        var inString = false
        var escaped = false
        var i = start
        while (i < html.length) {
            val c = html[i]
            if (inString) {
                if (escaped) escaped = false
                else if (c == '\\') escaped = true
                else if (c == '"') inString = false
            } else if (c == '"') {
                inString = true
            } else if (c == '{') {
                depth += 1
            } else if (c == '}') {
                depth -= 1
                if (depth == 0) {
                    return try { Json.parseObject(html.substring(start, i + 1)) } catch (_: Exception) { emptyMap() }
                }
            }
            i += 1
        }
        return emptyMap()
    }

    fun seriesOf(value: Any?): HongguoSeries? {
        val row = objectOf(value)
        val id = textOf(row["series_id"])
        val title = textOf(row["series_name"]).trim()
        if (id.isEmpty() || title.isEmpty()) return null
        return HongguoSeries(
            id = id,
            title = title,
            cover = textOf(row["series_cover"]),
            intro = textOf(row["series_intro"]).trim(),
            tags = arrayOf(row["tags"]).map(::textOf).filter { it.isNotEmpty() }.take(6),
            episodes = numberOf(row["episode_cnt"]).toInt(),
            freeEpisodes = numberOf(row["accessible_episode_cnt"]).toInt(),
            rating = numberOf(row["rating"]),
        )
    }

    fun parseList(html: String): HongguoList {
        val loader = objectOf(routerData(html)["loaderData"])
        val page = objectOf(loader["category_$"])
        val rows = arrayOf(page["recommendList"]).mapNotNull(::seriesOf)
        val pagination = objectOf(page["pagination"])
        return HongguoList(
            series = rows,
            page = numberOf(pagination["pageNum"]).toInt().takeIf { it > 0 } ?: 1,
            totalPages = numberOf(pagination["totalPages"]).toInt().takeIf { it > 0 } ?: 1,
            total = numberOf(pagination["total"]).toInt().takeIf { it > 0 } ?: rows.size,
        )
    }

    fun parseDetail(html: String): HongguoDetail {
        val loader = objectOf(routerData(html)["loaderData"])
        val page = objectOf(loader["detail_page"])
        val detail = objectOf(page["seriesDetail"])
        val series = seriesOf(detail) ?: throw HongguoError("红果这部剧的页面读不出信息")
        val social = objectOf(page["seriesSocialInfo"])
        val previews = arrayOf(detail["vid_list"]).map(::textOf).map(::previewUrl).filter { it.isNotEmpty() }
            .mapIndexed { index, url -> HongguoPreview(index + 1, url) }
        val rating = if (series.rating != 0.0) series.rating else numberOf(social["rating"])
        return HongguoDetail(
            series = series.copy(rating = rating, freeEpisodes = if (previews.isNotEmpty()) previews.size else series.freeEpisodes),
            previews = previews,
        )
    }

    /** 设置里的清晰度对应的流高度：4K 只有 1080p 及以下可用，就取最高的。 */
    private fun targetHeight(quality: Quality): Int = when (quality) {
        Quality.Q4K -> 2160
        Quality.Q1080P -> 1080
        Quality.Q720P -> 720
        Quality.Q480P -> 480
    }

    private fun streamHeight(stream: Map<String, Any?>): Int {
        // 红果的 definition 才是「360p」这种档位；竖屏流的 height 是像素高（360p 常是 640），
        // 和设置里的清晰度不是一个量纲，所以先看 definition。
        val label = textOf(stream["definition"]).trim().removeSuffix("p").removeSuffix("P").toIntOrNull()
        if (label != null && label > 0) return label
        return (stream["height"] as? Number)?.toInt() ?: 0
    }

    /** 从一组流里挑一档：先找不超过目标高度里最高的一档，没有就取最低的。只要普通 MP4。 */
    fun pickStream(streams: List<Map<String, Any?>>, quality: Quality): Map<String, Any?>? {
        val candidates = streams.filter { textOf(it["url"]).isNotEmpty() && it["hls"] != true && it["dash"] != true }
        if (candidates.isEmpty()) return null
        val sorted = candidates.sortedBy(::streamHeight)
        val target = targetHeight(quality)
        return sorted.lastOrNull { streamHeight(it) <= target } ?: sorted.first()
    }
}

data class HongguoSeries(
    val id: String,
    val title: String,
    val cover: String,
    val intro: String,
    val tags: List<String>,
    val episodes: Int,
    val freeEpisodes: Int,
    val rating: Double,
)

data class HongguoList(
    val series: List<HongguoSeries>,
    val page: Int,
    val totalPages: Int,
    val total: Int,
)

data class HongguoPreview(val episode: Int, val url: String)

data class HongguoDetail(
    val series: HongguoSeries,
    val previews: List<HongguoPreview>,
)

/** 实验：红果 App 接口给的一集。 */
data class HongguoEpisode(
    val number: Int,
    val id: String,
    val title: String?,
    val playable: Boolean,
)

/** 已经取流并解密完的一集，url 是本机文件地址。 */
data class HongguoPlayback(
    val url: String,
    val duration: Double,
    val definition: String,
)

class HongguoError(message: String, val code: String = "UNKNOWN") : RuntimeException(message)
