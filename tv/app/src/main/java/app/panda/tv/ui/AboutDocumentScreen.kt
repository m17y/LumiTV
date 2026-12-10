package app.panda.tv.ui

import android.content.Context
import android.os.Bundle
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.LinearLayout
import android.widget.ScrollView
import app.panda.tv.model.Copy
import java.io.IOException

enum class AboutDocument(val title: String, val assets: List<String>) {
    LICENSES(Copy.SettingsCopy.OPEN_SOURCE_LICENSES, listOf(
        "legal/LICENSE",
        "legal/THIRD_PARTY_NOTICES.md",
        "legal/tv-native.txt",
        "legal/Apache-2.0.txt",
        "legal/jsoup-MIT.txt",
        "legal/SLF4J-MIT.txt",
        "legal/OkHttp-Public-Suffix-NOTICE.txt",
        "legal/MPL-2.0.txt",
        "tvbox-js/legal/runtime-licenses.txt",
        "fonts/OFL.txt",
        "LICENSE-pinyin-pro.txt",
    )),
    SOURCES(Copy.SettingsCopy.THIRD_PARTY_SOURCES, listOf("legal/third-party-sources.txt")),
}

class AboutDocumentScreen(ctx: Context, nav: Navigator, private val document: AboutDocument) : Screen(ctx, nav) {
    override val showTopBar = false
    override val view = LinearLayout(ctx).apply {
        val m = Theme.metrics(ctx)
        orientation = LinearLayout.VERTICAL
        setPadding(m.pageH, m.safeV, m.pageH, m.safeV)
        setBackgroundColor(Theme.INK_950)
    }

    init {
        val heading = LinearLayout(ctx).apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, 0, 0, Theme.dp(ctx, 14))
        }
        heading.addView(Theme.label(ctx, document.title, sp = 21f, bold = true), LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        val back = Theme.pillButton(ctx, Copy.Action.BACK, icon = TvIcon.BACK).apply {
            id = View.generateViewId()
            setOnClickListener { nav.back() }
        }
        heading.addView(back)
        view.addView(heading)

        val scroll = ScrollView(ctx).apply {
            id = View.generateViewId()
            tag = "about-document"
            isFocusable = true
            isFocusableInTouchMode = true
            setPadding(Theme.dp(ctx, 16), Theme.dp(ctx, 12), Theme.dp(ctx, 16), Theme.dp(ctx, 12))
            background = Theme.box(Theme.INK_900, Theme.LINE, radiusDp = 14, ctx = ctx)
            Theme.configureScrollView(ctx, this)
            setOnKeyListener { _, code, event ->
                if (event.action != KeyEvent.ACTION_DOWN) return@setOnKeyListener false
                when (code) {
                    KeyEvent.KEYCODE_DPAD_DOWN -> { smoothScrollBy(0, height / 3); true }
                    KeyEvent.KEYCODE_DPAD_UP -> {
                        if (scrollY == 0) back.requestFocus() else smoothScrollBy(0, -height / 3)
                        true
                    }
                    else -> false
                }
            }
        }
        val body = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        for (file in document.assets) {
            val text = try {
                ctx.assets.open(file).bufferedReader().use { it.readText().trim() }
            } catch (_: IOException) {
                Copy.SettingsCopy.DOCUMENT_UNAVAILABLE + " (" + file + ")"
            }
            body.addView(Theme.label(ctx, text, sp = 14f, maxLines = 0).apply {
                setLineSpacing(Theme.dp(ctx, 4).toFloat(), 1f)
                setPadding(0, 0, 0, Theme.dp(ctx, 18))
            }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
        scroll.addView(body)
        view.addView(scroll, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        back.nextFocusDownId = scroll.id
        scroll.nextFocusUpId = back.id
        scroll.post { scroll.requestFocus() }
    }

    override fun saveRoute() = Bundle().apply {
        putString("page", "about")
        putString("document", document.name)
    }
}
