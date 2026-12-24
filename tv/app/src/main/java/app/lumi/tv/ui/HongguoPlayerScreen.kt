package app.lumi.tv.ui

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.os.Bundle
import android.view.Gravity
import android.view.KeyEvent
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem as Media3Item
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import app.lumi.tv.hongguo.Hongguo
import app.lumi.tv.model.Constants
import app.lumi.tv.model.Copy
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/** 红果的播放器：官方试看片段（直链）或实验模式的全集（取流 → 本机解密 → 本地文件）。 */
@OptIn(UnstableApi::class)
class HongguoPlayerScreen(
    ctx: Context,
    nav: Navigator,
    private val seriesId: String,
    firstEpisode: Int,
    private val previewUrl: String? = null,
    saved: Bundle? = null,
) : Screen(ctx, nav) {
    override val showTopBar: Boolean = false

    private val m = Theme.metrics(ctx)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val root = FrameLayout(ctx).apply {
        setBackgroundColor(Color.BLACK)
        isFocusable = true
        isFocusableInTouchMode = true
    }
    private val surfaceView = SurfaceView(ctx)
    private val centerSpinner = ProgressBar(ctx).apply {
        indeterminateTintList = ColorStateList.valueOf(Theme.BAMBOO_400)
    }
    private val titleTv = Theme.label(ctx, "", sp = 19f, color = Theme.PAPER_100, bold = true, maxLines = 2)
    private val statusTv = Theme.label(ctx, "", sp = 14.5f, color = Theme.PAPER_70, maxLines = 3).apply { gravity = Gravity.CENTER }
    private val hintTv = Theme.label(ctx, "确定 播放/暂停 · 左/右 快退快进 · 上/下 上一集/下一集 · 返回 退出", sp = 12f, color = Theme.PAPER_52)
    private val errorText = Theme.label(ctx, "", sp = 16f, color = Theme.PAPER_70, maxLines = 4).apply { gravity = Gravity.CENTER }
    private lateinit var errorBox: LinearLayout
    private lateinit var retryBtn: LinearLayout

    private var episodeNumber = firstEpisode
    private var episodesTotal = 0
    private var player: ExoPlayer? = null
    private var loadJob: Job? = null
    private var destroyed = false
    private var failed = false
    private var mediaGeneration = 0
    private var ready = false

    override val view: View get() = root

    init {
        buildLayout()
        buildPlayer()
        startEpisode(firstEpisode, previewUrl)
    }

    override fun saveRoute() = super.saveRoute().apply {
        putString("page", "hongguoplayer")
        putString("seriesId", seriesId)
        putInt("episode", episodeNumber)
        putString("previewUrl", previewUrl)
    }

    private fun buildLayout() {
        root.addView(surfaceView, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.CENTER))
        val top = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(m.pageH, m.safeV + Theme.dp(ctx, 14), m.pageH, Theme.dp(ctx, 14))
            setBackgroundColor(0x88000000.toInt())
        }
        top.addView(titleTv)
        root.addView(top, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP))

        val bottom = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            setPadding(m.pageH, Theme.dp(ctx, 10), m.pageH, m.safeV + Theme.dp(ctx, 12))
            setBackgroundColor(0x55000000)
        }
        bottom.addView(hintTv)
        root.addView(bottom, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM))

        val center = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
        }
        center.addView(centerSpinner, LinearLayout.LayoutParams(Theme.dp(ctx, 44), Theme.dp(ctx, 44)).apply { gravity = Gravity.CENTER_HORIZONTAL })
        center.addView(statusTv, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            gravity = Gravity.CENTER_HORIZONTAL
            topMargin = Theme.dp(ctx, 12)
        })
        root.addView(center, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER))

        errorBox = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(Theme.dp(ctx, 28), Theme.dp(ctx, 24), Theme.dp(ctx, 28), Theme.dp(ctx, 24))
            background = Theme.box(Theme.INK_900, Theme.LINE, radiusDp = 18, ctx = ctx)
            visibility = View.GONE
        }
        errorBox.addView(errorText, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            bottomMargin = Theme.dp(ctx, 14)
        })
        retryBtn = Theme.pillButton(ctx, Copy.Action.RETRY, padH = 16, padV = 8, sp = 13.5f)
        retryBtn.setOnClickListener { retry() }
        errorBox.addView(retryBtn)
        root.addView(errorBox, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER))
    }

    private fun buildPlayer() {
        val p = ExoPlayer.Builder(ctx, DefaultRenderersFactory(ctx).setEnableDecoderFallback(true)).build()
        p.setVideoSurfaceView(surfaceView)
        p.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                when (playbackState) {
                    Player.STATE_READY -> {
                        ready = true
                        centerSpinner.visibility = View.GONE
                        statusTv.visibility = View.GONE
                    }
                    Player.STATE_ENDED -> onEpisodeEnded()
                    else -> Unit
                }
            }

            override fun onRenderedFirstFrame() {
                centerSpinner.visibility = View.GONE
                statusTv.visibility = View.GONE
            }

            override fun onPlayerError(error: PlaybackException) {
                showError(error.errorCodeName ?: error.message ?: Copy.Hongguo.PLAYBACK_FAILED)
            }
        })
        player = p
    }

    /** 试看：previewUrl 非空。全集：走实验的取流 + 解密。 */
    private fun startEpisode(number: Int, preview: String?) {
        loadJob?.cancel()
        failed = false
        ready = false
        episodeNumber = number
        errorBox.visibility = View.GONE
        centerSpinner.visibility = View.VISIBLE
        statusTv.visibility = View.VISIBLE
        statusTv.text = if (preview != null) Copy.Hongguo.PREVIEW else Copy.Hongguo.EXPERIMENTAL_PREPARING
        titleTv.text = "红果短剧 · 第 $number 集"
        if (preview != null) {
            playUrl(preview, "")
            return
        }
        loadJob = scope.launch {
            try {
                val playback = nav.app.hongguo.play(seriesId, number, nav.app.userStore.get().settings.quality)
                if (destroyed) return@launch
                if (episodesTotal <= 0) {
                    episodesTotal = runCatching { nav.app.hongguo.episodes(seriesId).size }.getOrDefault(0)
                }
                if (playback.definition.isNotBlank()) titleTv.text = "红果短剧 · 第 $number 集 · ${playback.definition}"
                playUrl(playback.url, playback.definition)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (t: Throwable) {
                if (!destroyed) showError(t.message ?: Copy.Hongguo.PLAYBACK_FAILED)
            }
        }
    }

    private fun playUrl(url: String, definition: String) {
        val p = player ?: return
        val httpFactory = DefaultHttpDataSource.Factory()
            .setAllowCrossProtocolRedirects(true)
            .setConnectTimeoutMs(15_000)
            .setReadTimeoutMs(30_000)
            .setUserAgent("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36")
        httpFactory.setDefaultRequestProperties(mapOf("Referer" to Hongguo.ORIGIN + "/"))
        val source = DefaultMediaSourceFactory(httpFactory).createMediaSource(
            Media3Item.Builder().setUri(url).setMediaId("hongguo:${'$'}{++mediaGeneration}").build()
        )
        p.setMediaSource(source)
        p.prepare()
        p.playWhenReady = true
    }

    private fun onEpisodeEnded() {
        if (previewUrl != null) {
            statusTv.text = "试看结束"
            statusTv.visibility = View.VISIBLE
            centerSpinner.visibility = View.GONE
            return
        }
        if (episodeNumber < episodesTotal) {
            startEpisode(episodeNumber + 1, null)
        } else {
            statusTv.text = "已播完 · 按返回键退出"
            statusTv.visibility = View.VISIBLE
            centerSpinner.visibility = View.GONE
        }
    }

    private fun showError(message: String) {
        failed = true
        centerSpinner.visibility = View.GONE
        statusTv.visibility = View.GONE
        errorText.text = message
        errorBox.visibility = View.VISIBLE
        retryBtn.requestFocus()
    }

    private fun retry() {
        if (destroyed) return
        if (previewUrl != null) startEpisode(episodeNumber, previewUrl) else startEpisode(episodeNumber, null)
    }

    override fun onShown() {
        super.onShown()
        player?.let { if (ready && !failed && !it.isPlaying) it.play() }
    }

    override fun onBackPressed(): Boolean {
        nav.back()
        return true
    }

    override fun dispatchRemoteKey(event: KeyEvent): Boolean {
        if (event.action != KeyEvent.ACTION_DOWN) return false
        if (failed) return false
        val p = player ?: return false
        when (event.keyCode) {
            KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER,
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> {
                if (event.repeatCount == 0) {
                    if (p.isPlaying) p.pause() else p.play()
                }
                return true
            }
            KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_MEDIA_REWIND -> {
                seekBy(-Constants.SEEK_STEP_SECONDS * 1000L)
                return true
            }
            KeyEvent.KEYCODE_DPAD_RIGHT, KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> {
                seekBy(Constants.SEEK_STEP_SECONDS * 1000L)
                return true
            }
            KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_MEDIA_PREVIOUS -> {
                if (previewUrl == null && episodeNumber > 1 && event.repeatCount == 0) startEpisode(episodeNumber - 1, null)
                return true
            }
            KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_MEDIA_NEXT -> {
                if (previewUrl == null && episodesTotal > episodeNumber && event.repeatCount == 0) startEpisode(episodeNumber + 1, null)
                return true
            }
        }
        return false
    }

    private fun seekBy(deltaMs: Long) {
        val p = player ?: return
        val target = (p.currentPosition + deltaMs).coerceAtLeast(0L)
        p.seekTo(target)
    }

    override fun onDestroy() {
        destroyed = true
        loadJob?.cancel()
        player?.release()
        player = null
        scope.cancel()
    }
}
