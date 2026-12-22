package app.lumi.tv.ui

import android.content.Context
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Shader
import android.os.Build
import android.widget.SeekBar
import kotlin.math.roundToInt
import kotlin.math.roundToLong

/** Keep native touch and accessibility semantics while drawing the same timeline on each TV ROM. */
internal class TvSeekBar(ctx: Context) : SeekBar(ctx) {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val trackRadius = Theme.unit(ctx) * 2.5f
    private val thumbRadius = Theme.unit(ctx) * 5f

    init {
        max = 10_000
        progressDrawable = null
        thumb = null
        background = null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) defaultFocusHighlightEnabled = false
        val inset = Theme.dp(ctx, 12)
        setPadding(inset, 0, inset, 0)
        contentDescription = "播放进度"
        setAvailable(false)
    }

    fun setAvailable(available: Boolean) {
        if (isEnabled == available) return
        isEnabled = available
        isFocusableInTouchMode = available
        isFocusable = available
    }

    fun showPosition(positionMs: Long, bufferedMs: Long, durationMs: Long) {
        fun fraction(position: Long) = if (durationMs > 0L) {
            (position.coerceIn(0L, durationMs).toDouble() * max / durationMs).roundToInt()
        } else 0
        val played = fraction(positionMs)
        val buffered = fraction(bufferedMs)
        if (played == progress && buffered == secondaryProgress) return
        if (played != progress) progress = played
        if (buffered != secondaryProgress) secondaryProgress = buffered
        invalidate()
    }

    fun positionAt(value: Int, durationMs: Long): Long =
        (durationMs * (value.coerceIn(0, max).toDouble() / max)).roundToLong()

    override fun drawableStateChanged() {
        super.drawableStateChanged()
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        val start = paddingLeft.toFloat()
        val end = (width - paddingRight).toFloat()
        val center = height * 0.5f
        val played = start + (end - start) * progress / max
        val buffered = start + (end - start) * secondaryProgress / max
        val focused = isEnabled && hasFocus()
        drawTrack(canvas, start, end, center, Theme.LINE_2)
        drawTrack(canvas, start, buffered, center, Theme.PAPER_32)
        drawPlayed(canvas, start, played, center)
        if (isEnabled) {
            paint.color = if (focused) Theme.BAMBOO_300 else Theme.PAPER_50
            canvas.drawCircle(played, center, if (focused) thumbRadius * 1.4f else thumbRadius, paint)
        }
    }

    private fun drawTrack(canvas: Canvas, start: Float, end: Float, center: Float, color: Int) {
        if (end <= start) return
        paint.color = color
        canvas.drawRoundRect(start, center - trackRadius, end, center + trackRadius, trackRadius, trackRadius, paint)
    }

    /** 已播放段走整条 lumi 渐变，配色和手机 / 桌面的进度条一致。 */
    private fun drawPlayed(canvas: Canvas, start: Float, played: Float, center: Float) {
        if (played <= start) return
        paint.color = Theme.BAMBOO_400
        // 和手机 / 桌面一样：渐变按已播放的宽度整段铺满，而不是整条进度条上的一个切片。
        paint.shader = LinearGradient(start, center, played, center, Theme.LUMI_GRADIENT, null, Shader.TileMode.CLAMP)
        canvas.drawRoundRect(start, center - trackRadius, played, center + trackRadius, trackRadius, trackRadius, paint)
        paint.shader = null
    }
}
