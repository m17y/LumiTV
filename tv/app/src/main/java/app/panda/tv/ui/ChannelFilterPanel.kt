package app.panda.tv.ui

import android.content.Context
import android.content.res.ColorStateList
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.leanback.widget.BaseGridView
import androidx.recyclerview.widget.RecyclerView
import app.panda.tv.model.ChannelFilters
import app.panda.tv.model.ChannelQuery
import app.panda.tv.model.Copy

internal class ChannelFilterPanel(
    ctx: Context,
    filters: ChannelFilters,
    private val onPick: (ChannelQuery) -> Unit,
    onDismiss: () -> Unit,
) : FrameLayout(ctx) {
    private enum class Category(val label: String) {
        GENRE(Copy.Channel.GENRE), REGION(Copy.Channel.REGION), YEAR(Copy.Channel.YEAR)
    }

    private val choices = mapOf(
        Category.GENRE to listOf(Copy.Channel.ALL) + filters.genres,
        Category.REGION to listOf(Copy.Channel.ALL) + filters.regions,
        Category.YEAR to listOf(Copy.Channel.ALL) + filters.years,
    )
    private val columns = 6
    private val optionHeight = Theme.dp(ctx, 36)
    private val gap = Theme.dp(ctx, 8)
    private val rail = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        clipChildren = false
    }
    private val categoryButtons = mutableMapOf<Category, LinearLayout>()
    private var category = Category.GENRE
    private var query = ChannelQuery()
    private val options = OptionAdapter()
    private val grid = Theme.verticalGrid(ctx).apply {
        setNumColumns(columns)
        setHorizontalSpacing(gap)
        setVerticalSpacing(gap)
        setWindowAlignment(BaseGridView.WINDOW_ALIGN_BOTH_EDGE)
        setSmoothScrollMaxPendingMoves(2)
        adapter = options
    }

    init {
        visibility = GONE
        addView(View(ctx).apply {
            setBackgroundColor(Theme.SCRIM)
            setOnClickListener { onDismiss() }
            importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
        }, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))

        val body = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            background = Theme.box(Theme.INK_900, Theme.LINE_2, radiusDp = 16, ctx = ctx)
            val pad = Theme.dp(ctx, 14)
            setPadding(pad, pad, pad, pad)
            addView(rail, LinearLayout.LayoutParams(Theme.dp(ctx, 152), LinearLayout.LayoutParams.MATCH_PARENT).apply {
                rightMargin = Theme.dp(ctx, 16)
            })
            addView(grid, LinearLayout.LayoutParams(0, optionHeight * 3 + gap * 2, 1f))
        }
        val inset = Theme.metrics(ctx).pageH
        addView(body, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT, Gravity.TOP).apply {
            leftMargin = inset
            rightMargin = inset
            topMargin = Theme.dp(ctx, 56)
        })

        for (entry in Category.entries) {
            val button = Theme.pillButton(ctx, entry.label, padH = 12, padV = 6, sp = 13f, maxTextWidthDp = 115)
            categoryButtons[entry] = button
            rail.addView(button, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, optionHeight).apply {
                if (entry != Category.YEAR) bottomMargin = gap
            })
            button.setOnClickListener {
                showCategory(entry)
                focusOptions()
            }
            button.setOnFocusChangeListener { _, focused ->
                if (focused) showCategory(entry)
                Theme.setPillSelected(button, entry == category)
            }
            button.setOnKeyListener { _, code, event ->
                if (event.action != KeyEvent.ACTION_DOWN) return@setOnKeyListener false
                when (code) {
                    KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN -> {
                        val step = if (code == KeyEvent.KEYCODE_DPAD_UP) -1 else 1
                        Category.entries.getOrNull(entry.ordinal + step)?.let { categoryButtons.getValue(it).requestFocus() }
                        true
                    }
                    KeyEvent.KEYCODE_DPAD_RIGHT -> {
                        focusOptions()
                        true
                    }
                    KeyEvent.KEYCODE_DPAD_LEFT -> true
                    else -> false
                }
            }
        }

        grid.setOnKeyInterceptListener { event ->
            val position = grid.selectedPosition
            val last = options.itemCount - 1
            if (event.action != KeyEvent.ACTION_DOWN || position !in 0..last) return@setOnKeyInterceptListener false
            when (event.keyCode) {
                KeyEvent.KEYCODE_DPAD_LEFT -> position % columns == 0 && categoryButtons.getValue(category).requestFocus()
                KeyEvent.KEYCODE_DPAD_RIGHT -> position == last || position % columns == columns - 1
                KeyEvent.KEYCODE_DPAD_UP -> position < columns
                KeyEvent.KEYCODE_DPAD_DOWN -> {
                    if (position / columns == last / columns) true
                    else if (position + columns > last) {
                        grid.setSelectedPositionSmooth(last)
                        true
                    }
                    else false
                }
                else -> false
            }
        }
    }

    fun open(withQuery: ChannelQuery) {
        query = withQuery
        visibility = VISIBLE
        for ((entry, button) in categoryButtons) {
            val value = selected(entry)
            (button.getChildAt(0) as TextView).text = if (value == null) entry.label else "${entry.label} · $value"
        }
        showCategory(category)
        categoryButtons.getValue(category).requestFocus()
    }

    private fun selected(entry: Category): String? = when (entry) {
        Category.GENRE -> query.genre
        Category.REGION -> query.region
        Category.YEAR -> query.year
    }

    private fun showCategory(entry: Category) {
        category = entry
        val labels = choices.getValue(entry)
        val selection = selected(entry) ?: Copy.Channel.ALL
        if (options.labels !== labels || options.selection != selection) {
            options.labels = labels
            options.selection = selection
            options.notifyDataSetChanged()
            grid.selectedPosition = labels.indexOf(selection).coerceAtLeast(0)
        }
        for ((key, button) in categoryButtons) Theme.setPillSelected(button, key == category)
    }

    private fun focusOptions() {
        if (visibility == VISIBLE) grid.requestFocus()
    }

    private inner class OptionAdapter : RecyclerView.Adapter<OptionAdapter.Holder>() {
        var labels: List<String> = emptyList()
        var selection: String? = null

        override fun getItemCount(): Int = labels.size

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): Holder {
            val label = Theme.label(context, sp = 13f).apply {
                layoutParams = RecyclerView.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, optionHeight)
                gravity = Gravity.CENTER
                setPadding(gap, 0, gap, 0)
                isFocusable = true
                isFocusableInTouchMode = true
                isClickable = true
                background = Theme.focusBox(context, Theme.INK_850, Theme.FILL_2, radiusDp = 8)
                setTextColor(ColorStateList(
                    arrayOf(intArrayOf(android.R.attr.state_focused), intArrayOf(android.R.attr.state_selected), intArrayOf()),
                    intArrayOf(Theme.PAPER_50, Theme.BAMBOO_400, Theme.PAPER_100),
                ))
            }
            return Holder(label)
        }

        override fun onBindViewHolder(holder: Holder, position: Int) {
            val boundCategory = category
            val label = labels[position]
            holder.label.text = label
            holder.label.isSelected = label == selection
            holder.label.setOnClickListener {
                if (category != boundCategory) return@setOnClickListener
                val value = label.takeUnless { it == Copy.Channel.ALL }
                onPick(when (boundCategory) {
                    Category.GENRE -> query.copy(genre = value)
                    Category.REGION -> query.copy(region = value)
                    Category.YEAR -> query.copy(year = value)
                })
            }
        }

        inner class Holder(val label: TextView) : RecyclerView.ViewHolder(label)
    }
}
