package app.lumi.tv.ui

import android.content.Context
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import androidx.recyclerview.widget.RecyclerView
import app.lumi.tv.hongguo.Hongguo
import app.lumi.tv.hongguo.HongguoSeries
import app.lumi.tv.model.Copy
import app.lumi.tv.model.MediaItem
import app.lumi.tv.model.MediaType
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/** 红果短剧的网页版目录：真人剧 / 漫剧 / AI剧，每页 24 部。 */
class HongguoScreen(ctx: Context, nav: Navigator, saved: Bundle? = null) : Screen(ctx, nav) {
    override val activeTab: String = "hongguo"

    private val m = Theme.metrics(ctx)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val root = FrameLayout(ctx)
    private val page = Theme.headerFirstColumn(ctx).apply { clipChildren = true }
    private val headerWrap = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        setBackgroundColor(Theme.INK_950)
        layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
    }
    private val barRow = LinearLayout(ctx).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(m.pageH, Theme.dp(ctx, 12), m.pageH, Theme.dp(ctx, 10))
    }
    private val contentBox = FrameLayout(ctx).apply {
        clipChildren = true
        clipToPadding = true
    }
    private val kindButtons = LinkedHashMap<String, LinearLayout>()
    private var kind = Hongguo.safeKind(saved?.getString("kind") ?: Hongguo.KINDS.first().first)
    private val items = ArrayList<HongguoSeries>()
    private val gridAdapter = GridAdapter()

    private val grid = Theme.verticalGrid(ctx, contentBox).apply {
        setHorizontalSpacing(m.gridGapH)
        setVerticalSpacing(m.gridGapV)
        setPadding(m.pageH, Theme.dp(ctx, 12), m.pageH, Theme.dp(ctx, 10))
        Theme.bindGridHeaderNavigation(this, columns = 6, onReachEnd = ::onGridEnd) { kindButtons[kind] }
    }

    private var pageNum = 1
    private var totalPages = 1
    private var loading = false
    private var initialLoaded = false
    private var destroyed = false
    private var focusGridOnLoad = false
    private var loadJob: Job? = null
    private var restorePosition = saved?.getInt("position", -1) ?: -1

    override val view: View get() = root

    init {
        buildBar()
        grid.adapter = gridAdapter
        page.addView(headerWrap)
        page.addView(contentBox, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        root.addView(page, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        reload()
    }

    override fun saveRoute() = super.saveRoute().apply {
        putString("kind", kind)
        putInt("position", grid.selectedPosition)
    }

    private fun buildBar() {
        barRow.addView(Theme.label(ctx, Copy.Hongguo.TITLE, sp = 21f, color = Theme.PAPER_100, bold = true))
        barRow.addView(View(ctx), LinearLayout.LayoutParams(Theme.dp(ctx, 18), 1))
        for ((key, label) in Hongguo.KINDS) {
            val pill = Theme.pillButton(ctx, label, padH = 16, padV = 7, sp = 13.5f).apply {
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    rightMargin = Theme.dp(ctx, 8)
                }
                setOnClickListener { switchKind(key) }
            }
            kindButtons[key] = pill
            barRow.addView(pill)
        }
        barRow.addView(View(ctx), LinearLayout.LayoutParams(0, 1, 1f))
        barRow.addView(Theme.label(ctx, "网页版只放试看；设置 → 红果实验 可播全集", sp = 12f, color = Theme.PAPER_52))
        headerWrap.addView(barRow)
        refreshKinds()
    }

    private fun refreshKinds() {
        for ((key, btn) in kindButtons) Theme.setPillSelected(btn, key == kind)
    }

    private fun switchKind(next: String) {
        val safe = Hongguo.safeKind(next)
        if (safe == kind) return
        kind = safe
        refreshKinds()
        focusGridOnLoad = true
        reload()
    }

    private fun reload() {
        loadJob?.cancel()
        loading = false
        initialLoaded = false
        pageNum = 1
        totalPages = 1
        items.clear()
        gridAdapter.notifyDataSetChanged()
        contentBox.removeAllViews()
        contentBox.addView(Theme.loadingBox(ctx, Copy.Hongguo.LOADING))
        loadPage(initial = true)
    }

    private fun loadPage(initial: Boolean) {
        if (destroyed || loading) return
        loading = true
        loadJob = scope.launch {
            try {
                val result = nav.app.hongguo.list(kind, if (initial) 1 else pageNum + 1)
                if (destroyed) return@launch
                val seen = items.map { it.id }.toHashSet()
                val added = result.series.filter { seen.add(it.id) }
                items.addAll(added)
                pageNum = if (initial) result.page.coerceAtLeast(1) else pageNum + 1
                totalPages = result.totalPages
                loading = false
                if (initial) {
                    initialLoaded = true
                    showItems()
                } else {
                    gridAdapter.notifyDataSetChanged()
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (t: Throwable) {
                loading = false
                if (destroyed) return@launch
                if (initial) {
                    contentBox.removeAllViews()
                    contentBox.addView(Theme.emptyOrErrorBox(ctx, t.message ?: Copy.Hongguo.EMPTY, Copy.Action.RETRY) { reload() })
                } else {
                    nav.toast(t.message ?: Copy.Hongguo.EMPTY)
                }
            }
        }
    }

    private fun showItems() {
        contentBox.removeAllViews()
        if (items.isEmpty()) {
            contentBox.addView(Theme.emptyOrErrorBox(ctx, Copy.Hongguo.EMPTY))
            return
        }
        contentBox.addView(grid, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        gridAdapter.notifyDataSetChanged()
        grid.scrollToPosition(0)
        grid.selectedPosition = if (restorePosition in items.indices) restorePosition else 0
        if (restorePosition in items.indices) {
            restorePosition = -1
        }
        if (focusGridOnLoad) {
            focusGridOnLoad = false
            grid.post { if (grid.isShown) grid.requestFocus() }
        }
    }

    private fun onGridEnd(position: Int, isNewPress: Boolean) {
        loadMore()
    }

    private fun loadMore() {
        if (destroyed || loading || !initialLoaded || pageNum >= totalPages) return
        loadPage(initial = false)
    }

    override fun onDestroy() {
        destroyed = true
        loadJob?.cancel()
        scope.cancel()
    }

    private fun toCard(series: HongguoSeries): MediaItem = MediaItem(
        id = "hongguo:" + series.id,
        title = series.title,
        type = MediaType.SHORT,
        genres = series.tags,
        poster = series.cover,
        synopsis = series.intro,
        episodes = series.episodes.takeIf { it > 0 },
        score = series.rating.takeIf { it > 0 },
        unit = "集",
    )

    private inner class GridAdapter : RecyclerView.Adapter<GridAdapter.VH>() {
        init { setHasStableIds(true) }

        override fun getItemId(position: Int): Long = items[position].id.hashCode().toLong()

        override fun getItemCount(): Int = items.size

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH = VH(MediaCardView(ctx, wide = false))

        override fun onBindViewHolder(holder: VH, position: Int) {
            val series = items[position]
            val sub = if (series.episodes > 0) Copy.fmt(Copy.Hongguo.EPISODES, "n" to series.episodes) else null
            holder.card.bind(nav.app, toCard(series), subtitleOverride = sub)
            holder.card.setOnClickListener { nav.openHongguoDetail(series.id) }
        }

        inner class VH(val card: MediaCardView) : RecyclerView.ViewHolder(card)
    }
}
