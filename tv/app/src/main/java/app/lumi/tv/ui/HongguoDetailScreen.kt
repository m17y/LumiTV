package app.lumi.tv.ui

import android.content.Context
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import app.lumi.tv.hongguo.HongguoDetail
import app.lumi.tv.hongguo.HongguoEpisode
import app.lumi.tv.hongguo.HongguoPreview
import app.lumi.tv.model.Copy
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/** 红果一部剧的详情：官方试看 + 实验开关下的全部剧集。 */
class HongguoDetailScreen(
    ctx: Context,
    nav: Navigator,
    private val seriesId: String,
    saved: Bundle? = null,
) : Screen(ctx, nav) {
    private val m = Theme.metrics(ctx)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val root = FrameLayout(ctx)
    private val scroll: ScrollView = Theme.focusScrollView(ctx)
    private val col = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(m.pageH, Theme.dp(ctx, 14), m.pageH, Theme.dp(ctx, 30))
    }

    private var detail: HongguoDetail? = null
    private var detailError: String? = null
    private var detailLoading = false
    private var episodes: List<HongguoEpisode>? = null
    private var episodesError: String? = null
    private var episodesLoading = false
    private var experimental: Boolean? = null
    private var destroyed = false
    private var detailJob: Job? = null
    private var episodeJob: Job? = null

    override val view: View get() = root

    init {
        scroll.addView(col, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        root.addView(scroll, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        Theme.configureScrollView(ctx, scroll)
        render()
        loadDetail()
    }

    override fun saveRoute() = super.saveRoute().apply {
        putString("page", "hongguodetail")
        putString("seriesId", seriesId)
    }

    override fun onShown() {
        super.onShown()
        val enabled = nav.app.userStore.get().settings.hongguoExperimental
        if (experimental != enabled) {
            experimental = enabled
            if (enabled) loadEpisodes() else {
                episodeJob?.cancel()
                episodeJob = null
                episodesLoading = false
                episodes = null
                episodesError = null
            }
            render()
        }
    }

    override fun onDestroy() {
        destroyed = true
        detailJob?.cancel()
        episodeJob?.cancel()
        scope.cancel()
    }

    private fun loadDetail() {
        if (detailLoading) return
        detailLoading = true
        detailError = null
        render()
        detailJob = scope.launch {
            try {
                val loaded = nav.app.hongguo.detail(seriesId)
                if (destroyed) return@launch
                detail = loaded
                detailLoading = false
                render()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (t: Throwable) {
                if (destroyed) return@launch
                detailLoading = false
                detailError = t.message ?: "红果这部剧的页面读不出信息"
                render()
            }
        }
    }

    private fun loadEpisodes() {
        if (episodesLoading || episodes != null) return
        episodesLoading = true
        episodesError = null
        render()
        episodeJob = scope.launch {
            try {
                val loaded = nav.app.hongguo.episodes(seriesId)
                if (destroyed) return@launch
                episodes = loaded
                episodesLoading = false
                render()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (t: Throwable) {
                if (destroyed) return@launch
                episodesLoading = false
                episodesError = t.message ?: Copy.Hongguo.EXPERIMENTAL_LOADING
                render()
            }
        }
    }

    private fun render() {
        col.removeAllViews()
        val loaded = detail
        if (loaded == null) {
            if (detailError != null) {
                col.addView(errorBlock(detailError!!) { loadDetail() })
            } else {
                col.addView(loadingLabel(Copy.Hongguo.LOADING))
            }
            return
        }
        buildHero(loaded)
        buildPreviews(loaded.previews)
        buildExperimental()
    }

    private fun loadingLabel(text: String): TextView = Theme.label(ctx, text, sp = 15f, color = Theme.PAPER_70).apply {
        gravity = Gravity.CENTER
        setPadding(0, Theme.dp(ctx, 40), 0, Theme.dp(ctx, 40))
        layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
    }

    private fun errorBlock(message: String, retry: () -> Unit): LinearLayout {
        val box = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(0, Theme.dp(ctx, 40), 0, Theme.dp(ctx, 40))
        }
        box.addView(Theme.label(ctx, message, sp = 15f, color = Theme.PAPER_70, maxLines = 4).apply {
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                bottomMargin = Theme.dp(ctx, 14)
            }
        })
        val retryButton = Theme.pillButton(ctx, Copy.Action.RETRY, padH = 16, padV = 8)
        retryButton.setOnClickListener { retry() }
        box.addView(retryButton)
        return box
    }

    private fun sectionTitle(text: String): TextView = Theme.label(ctx, text, sp = 16.5f, color = Theme.PAPER_100, bold = true).apply {
        setPadding(0, Theme.dp(ctx, 22), 0, Theme.dp(ctx, 10))
    }

    private fun buildHero(loaded: HongguoDetail) {
        val series = loaded.series
        val hero = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.TOP
        }
        val cover = ImageView(ctx).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            layoutParams = LinearLayout.LayoutParams(Theme.dp(ctx, 116), Theme.dp(ctx, 162))
            contentDescription = series.title
        }
        nav.app.images.load(cover, series.cover, Theme.dp(ctx, 116), Theme.dp(ctx, 162))
        hero.addView(cover)
        val info = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                leftMargin = Theme.dp(ctx, 22)
            }
        }
        info.addView(Theme.label(ctx, series.title, sp = 23f, color = Theme.PAPER_100, bold = true, maxLines = 2))
        val meta = ArrayList<String>()
        if (series.rating > 0) meta.add(String.format(java.util.Locale.US, "评分 %.1f", series.rating))
        if (series.episodes > 0) meta.add(Copy.fmt(Copy.Hongguo.EPISODES, "n" to series.episodes))
        if (series.freeEpisodes > 0) meta.add(Copy.fmt(Copy.Hongguo.FREE_EPISODES, "n" to series.freeEpisodes))
        if (meta.isNotEmpty()) info.addView(Theme.label(ctx, meta.joinToString("  ·  "), sp = 13.5f, color = Theme.PAPER_70))
        if (series.tags.isNotEmpty()) {
            info.addView(Theme.label(ctx, series.tags.joinToString(" / "), sp = 13f, color = Theme.BAMBOO_400).apply {
                setPadding(0, Theme.dp(ctx, 6), 0, 0)
            })
        }
        if (series.intro.isNotBlank()) {
            info.addView(Theme.label(ctx, series.intro, sp = 13.5f, color = Theme.PAPER_70, maxLines = 4).apply {
                setPadding(0, Theme.dp(ctx, 8), 0, 0)
            })
        }
        hero.addView(info)
        col.addView(hero)
    }

    private fun wrapRows(buttons: List<View>, perRow: Int = 6): LinearLayout {
        val wrap = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        for (chunk in buttons.chunked(perRow)) {
            val row = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    bottomMargin = Theme.dp(ctx, 8)
                }
            }
            for (view in chunk) {
                val lp = (view.layoutParams as? LinearLayout.LayoutParams) ?: LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                )
                lp.rightMargin = Theme.dp(ctx, 8)
                view.layoutParams = lp
                row.addView(view)
            }
            wrap.addView(row)
        }
        return wrap
    }

    private fun buildPreviews(previews: List<HongguoPreview>) {
        col.addView(sectionTitle(Copy.Hongguo.PREVIEW))
        if (previews.isEmpty()) {
            col.addView(Theme.label(ctx, Copy.Hongguo.NO_PREVIEW, sp = 14f, color = Theme.PAPER_52))
            return
        }
        val buttons = previews.map { preview ->
            val button = Theme.pillButton(ctx, "试看第 ${preview.episode} 集", padH = 16, padV = 8, sp = 13.5f)
            button.setOnClickListener { nav.openHongguoPlayer(seriesId, preview.episode, preview.url) }
            button
        }
        col.addView(wrapRows(buttons))
    }

    private fun buildExperimental() {
        col.addView(sectionTitle(Copy.Hongguo.EXPERIMENTAL_EPISODES))
        if (experimental != true) {
            col.addView(Theme.label(ctx, "在设置里打开「红果实验：播全集」，就能在这里直接播红果的全集（在本机解密）。", sp = 13.5f, color = Theme.PAPER_70, maxLines = 3))
            val go = Theme.pillButton(ctx, "去设置", padH = 16, padV = 8, sp = 13.5f)
            go.setOnClickListener { nav.openSettings() }
            col.addView(go, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = Theme.dp(ctx, 10)
            })
            return
        }
        if (episodesLoading) {
            col.addView(loadingLabel(Copy.Hongguo.EXPERIMENTAL_LOADING))
            return
        }
        if (episodesError != null) {
            col.addView(errorBlock(episodesError!!) { loadEpisodes() })
            return
        }
        val list = episodes ?: return
        val buttons = list.map { episode ->
            val button = Theme.pillButton(ctx, "第 ${episode.number} 集", padH = 14, padV = 7, sp = 13f)
            button.setOnClickListener { nav.openHongguoPlayer(seriesId, episode.number, null) }
            if (!episode.playable) {
                button.isFocusable = false
                button.isClickable = false
                button.alpha = 0.35f
            }
            button as View
        }
        col.addView(wrapRows(buttons))
    }
}
