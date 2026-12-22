package app.lumi.tv.ui

import android.content.Context
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Shader
import android.view.View
import androidx.core.graphics.PathParser

/** 顶栏的 lumi 字标（i 的点是一颗播放键）。路径由 apk-idot-dark.svg 的字标转曲而来，透明底、不加边框。 */
class LumiLogoView(context: Context) : View(context) {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val textPath = PathParser.createPathFromPathData(TEXT_PATH)
    private val playPath = PathParser.createPathFromPathData(PLAY_PATH)
    private val textGradient = gradient(TEXT_BOUNDS)
    private val playGradient = gradient(PLAY_BOUNDS)

    private fun gradient(bounds: RectF) = LinearGradient(
        bounds.left + bounds.width() * 0.04f, bounds.top + bounds.height() * 0.05f,
        bounds.left + bounds.width() * 0.96f, bounds.top + bounds.height() * 0.95f,
        GRADIENT_COLORS, GRADIENT_STOPS, Shader.TileMode.CLAMP,
    )

    override fun onDraw(canvas: Canvas) {
        val scale = minOf(width / VIEW_WIDTH, height / VIEW_HEIGHT)
        if (scale <= 0f) return
        canvas.save()
        canvas.translate((width - VIEW_WIDTH * scale) / 2f, (height - VIEW_HEIGHT * scale) / 2f)
        canvas.scale(scale, scale)
        canvas.translate(-VIEW_LEFT, -VIEW_TOP)
        paint.shader = textGradient
        canvas.drawPath(textPath, paint)
        paint.shader = playGradient
        canvas.drawPath(playPath, paint)
        canvas.restore()
    }

    companion object {
        private const val VIEW_LEFT = 53.09f
        private const val VIEW_TOP = 119.75f
        private const val VIEW_WIDTH = 335.78f
        private const val VIEW_HEIGHT = 168.33f
        const val ASPECT = VIEW_WIDTH / VIEW_HEIGHT
        private val GRADIENT_COLORS = intArrayOf(
            0xFFFFD79A.toInt(), 0xFFFF8F80.toInt(), 0xFFD95BE4.toInt(), 0xFF7C74FF.toInt(), 0xFF3ED6E4.toInt(),
        )
        private val GRADIENT_STOPS = floatArrayOf(0f, 0.22f, 0.48f, 0.74f, 1f)
        private val TEXT_BOUNDS = RectF(59.09f, 156.24f, 374.91f, 282.08f)
        private val PLAY_BOUNDS = RectF(348.54f, 125.75f, 382.87f, 163.19f)
        private const val TEXT_PATH = "M59.09 268.3V170.01Q59.09 163.21 62.12 159.72Q65.15 156.24 70.3 156.24Q75.44 156.24 78.6 159.68Q81.75 163.12 81.75 170.01V268.3Q81.75 275.19 78.55 278.63Q75.36 282.08 70.3 282.08Q65.31 282.08 62.2 278.51Q59.09 274.94 59.09 268.3ZM162.01 269.29V266.39Q157.94 271.53 153.46 275.02Q148.98 278.51 143.67 280.21Q138.35 281.91 131.55 281.91Q123.33 281.91 116.81 278.51Q110.3 275.1 106.73 269.13Q102.49 261.9 102.49 248.37V203.47Q102.49 196.66 105.57 193.3Q108.64 189.94 113.7 189.94Q118.85 189.94 122 193.34Q125.16 196.74 125.16 203.47V239.74Q125.16 247.63 126.48 252.98Q127.81 258.33 131.26 261.36Q134.7 264.39 140.6 264.39Q146.32 264.39 151.39 260.99Q156.45 257.59 158.77 252.11Q160.68 247.29 160.68 231.03V203.47Q160.68 196.74 163.84 193.34Q166.99 189.94 172.06 189.94Q177.12 189.94 180.19 193.3Q183.26 196.66 183.26 203.47V269.13Q183.26 275.6 180.31 278.84Q177.37 282.08 172.72 282.08Q168.07 282.08 165.04 278.71Q162.01 275.35 162.01 269.29ZM279.21 237.67V267.8Q279.21 274.94 275.97 278.51Q272.74 282.08 267.42 282.08Q262.28 282.08 259.08 278.51Q255.89 274.94 255.89 267.8V231.69Q255.89 223.14 255.3 218.41Q254.72 213.68 252.15 210.65Q249.58 207.62 244.02 207.62Q232.89 207.62 229.36 215.25Q225.84 222.89 225.84 237.17V267.8Q225.84 274.85 222.64 278.46Q219.44 282.08 214.22 282.08Q209.07 282.08 205.79 278.46Q202.51 274.85 202.51 267.8V202.97Q202.51 196.58 205.46 193.26Q208.4 189.94 213.22 189.94Q217.87 189.94 220.98 193.05Q224.09 196.16 224.09 201.64V203.8Q229.99 196.74 236.71 193.42Q243.43 190.1 251.65 190.1Q260.2 190.1 266.34 193.51Q272.49 196.91 276.47 203.8Q282.2 196.83 288.76 193.46Q295.31 190.1 303.28 190.1Q312.58 190.1 319.3 193.75Q326.03 197.41 329.35 204.21Q332.25 210.36 332.25 223.55V267.8Q332.25 274.94 329.02 278.51Q325.78 282.08 320.47 282.08Q315.32 282.08 312.04 278.46Q308.76 274.85 308.76 267.8V229.7Q308.76 222.39 308.14 217.99Q307.52 213.59 304.78 210.61Q302.04 207.62 296.48 207.62Q291.99 207.62 287.97 210.27Q283.94 212.93 281.7 217.41Q279.21 223.14 279.21 237.67ZM374.91 202.8V268.3Q374.91 275.1 371.67 278.59Q368.44 282.08 363.46 282.08Q358.48 282.08 355.36 278.51Q352.25 274.94 352.25 268.3V203.47Q352.25 196.74 355.36 193.34Q358.48 189.94 363.46 189.94Q368.44 189.94 371.67 193.34Q374.91 196.74 374.91 202.8Z"
        private const val PLAY_PATH = "M117.6 77.64 Q92 62 92 92L92 164 Q92 194 117.6 178.36L174.4 143.64 Q200 128 174.4 112.36 Z"
    }
}

enum class TvIcon {
    SEARCH, HEART, HISTORY, SETTINGS, PLAY, PAUSE, NEXT, FORWARD, REWIND,
    EPISODES, LINE, SPEED, QUALITY, CHEVRON_LEFT, CHEVRON_RIGHT, ALERT, REFRESH, TRASH, BACK
}

class TvIconView(context: Context, private var icon: TvIcon, tint: Int = Theme.PAPER_100) : View(context) {
    private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = tint
        style = Paint.Style.STROKE
        strokeWidth = 2f
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = tint
        style = Paint.Style.FILL
    }
    private val path = Path()
    private val rect = RectF()

    fun setIcon(next: TvIcon) {
        icon = next
        invalidate()
    }

    fun setTint(color: Int) {
        strokePaint.color = color
        fillPaint.color = color
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        val s = minOf(width, height) / 24f
        canvas.save()
        canvas.translate((width - 24f * s) / 2f, (height - 24f * s) / 2f)
        canvas.scale(s, s)
        strokePaint.strokeWidth = 2f

        when (icon) {
            TvIcon.SEARCH -> {
                canvas.drawCircle(11f, 11f, 7.5f, strokePaint)
                canvas.drawLine(16.5f, 16.5f, 21f, 21f, strokePaint)
            }
            TvIcon.HEART -> {
                path.reset()
                path.moveTo(12f, 20.5f)
                path.cubicTo(4f, 14.5f, 2.5f, 10f, 3f, 7.5f)
                path.cubicTo(3.5f, 4.5f, 6.5f, 3.5f, 9f, 4.5f)
                path.cubicTo(10.5f, 5.1f, 11.4f, 6.2f, 12f, 7.2f)
                path.cubicTo(12.6f, 6.2f, 13.5f, 5.1f, 15f, 4.5f)
                path.cubicTo(17.5f, 3.5f, 20.5f, 4.5f, 21f, 7.5f)
                path.cubicTo(21.5f, 10f, 20f, 14.5f, 12f, 20.5f)
                path.close()
                canvas.drawPath(path, strokePaint)
            }
            TvIcon.HISTORY -> {
                rect.set(3f, 3f, 21f, 21f)
                canvas.drawArc(rect, 160f, 270f, false, strokePaint)
                canvas.drawLine(3f, 4f, 3f, 8.5f, strokePaint)
                canvas.drawLine(3f, 8.5f, 7.5f, 8.5f, strokePaint)
                canvas.drawLine(12f, 7f, 12f, 12f, strokePaint)
                canvas.drawLine(12f, 12f, 16f, 14f, strokePaint)
            }
            TvIcon.SETTINGS -> {
                canvas.drawCircle(12f, 12f, 3.2f, strokePaint)
                canvas.drawCircle(12f, 12f, 8.2f, strokePaint)
                for (a in 0 until 8) {
                    val rad = Math.toRadians(a * 45.0)
                    val x1 = (12.0 + 8.5 * Math.cos(rad)).toFloat()
                    val y1 = (12.0 + 8.5 * Math.sin(rad)).toFloat()
                    val x2 = (12.0 + 10.5 * Math.cos(rad)).toFloat()
                    val y2 = (12.0 + 10.5 * Math.sin(rad)).toFloat()
                    canvas.drawLine(x1, y1, x2, y2, strokePaint)
                }
            }
            TvIcon.PLAY -> {
                path.reset()
                path.moveTo(7.5f, 5f)
                path.lineTo(19f, 12f)
                path.lineTo(7.5f, 19f)
                path.close()
                canvas.drawPath(path, fillPaint)
            }
            TvIcon.PAUSE -> {
                rect.set(6f, 4.5f, 10.2f, 19.5f)
                canvas.drawRoundRect(rect, 1.2f, 1.2f, fillPaint)
                rect.set(13.8f, 4.5f, 18f, 19.5f)
                canvas.drawRoundRect(rect, 1.2f, 1.2f, fillPaint)
            }
            TvIcon.NEXT -> {
                path.reset()
                path.moveTo(4.5f, 5.5f)
                path.lineTo(15f, 12f)
                path.lineTo(4.5f, 18.5f)
                path.close()
                canvas.drawPath(path, fillPaint)
                rect.set(17.2f, 5f, 20f, 19f)
                canvas.drawRoundRect(rect, 1f, 1f, fillPaint)
            }
            TvIcon.FORWARD -> drawArrowPair(canvas, false)
            TvIcon.REWIND -> drawArrowPair(canvas, true)
            TvIcon.EPISODES -> {
                canvas.drawLine(3f, 5.5f, 20f, 5.5f, strokePaint)
                canvas.drawLine(3f, 12f, 11f, 12f, strokePaint)
                canvas.drawLine(3f, 18.5f, 11f, 18.5f, strokePaint)
                path.reset()
                path.moveTo(15f, 11.5f); path.lineTo(21f, 15.2f); path.lineTo(15f, 19f); path.close()
                canvas.drawPath(path, fillPaint)
            }
            TvIcon.LINE -> {
                canvas.drawLine(4f, 6f, 20f, 6f, strokePaint)
                canvas.drawLine(4f, 12f, 20f, 12f, strokePaint)
                canvas.drawLine(4f, 18f, 20f, 18f, strokePaint)
                canvas.drawCircle(8f, 6f, 2f, fillPaint)
                canvas.drawCircle(16f, 12f, 2f, fillPaint)
                canvas.drawCircle(10f, 18f, 2f, fillPaint)
            }
            TvIcon.SPEED -> {
                rect.set(3f, 4f, 21f, 22f)
                canvas.drawArc(rect, 200f, 140f, false, strokePaint)
                canvas.drawLine(12f, 14f, 16.5f, 9.5f, strokePaint)
            }
            TvIcon.QUALITY -> {
                rect.set(3f, 5f, 21f, 19f)
                canvas.drawRoundRect(rect, 2f, 2f, strokePaint)
                canvas.drawLine(7.5f, 9f, 7.5f, 15f, strokePaint)
                canvas.drawLine(11f, 9f, 11f, 15f, strokePaint)
                canvas.drawLine(7.5f, 12f, 11f, 12f, strokePaint)
                canvas.drawLine(14.5f, 9f, 14.5f, 15f, strokePaint)
                rect.set(12.5f, 9f, 17.5f, 15f)
                canvas.drawArc(rect, -90f, 180f, false, strokePaint)
            }
            TvIcon.CHEVRON_LEFT -> {
                canvas.drawLine(15f, 6f, 9f, 12f, strokePaint)
                canvas.drawLine(9f, 12f, 15f, 18f, strokePaint)
            }
            TvIcon.CHEVRON_RIGHT -> {
                canvas.drawLine(9f, 6f, 15f, 12f, strokePaint)
                canvas.drawLine(15f, 12f, 9f, 18f, strokePaint)
            }
            TvIcon.ALERT -> {
                canvas.drawCircle(12f, 12f, 9.5f, strokePaint)
                canvas.drawLine(12f, 8f, 12f, 13f, strokePaint)
                canvas.drawCircle(12f, 16.3f, 0.9f, fillPaint)
            }
            TvIcon.REFRESH -> {
                rect.set(3.5f, 3.5f, 20.5f, 20.5f)
                canvas.drawArc(rect, 20f, 300f, false, strokePaint)
                canvas.drawLine(20.5f, 4f, 20.5f, 9f, strokePaint)
                canvas.drawLine(15.5f, 9f, 20.5f, 9f, strokePaint)
            }
            TvIcon.TRASH -> {
                canvas.drawLine(4f, 6f, 20f, 6f, strokePaint)
                canvas.drawLine(9f, 3.5f, 15f, 3.5f, strokePaint)
                rect.set(6f, 6f, 18f, 20f)
                canvas.drawRoundRect(rect, 1.5f, 1.5f, strokePaint)
                canvas.drawLine(10f, 10f, 10f, 16f, strokePaint)
                canvas.drawLine(14f, 10f, 14f, 16f, strokePaint)
            }
            TvIcon.BACK -> {
                canvas.drawLine(19f, 12f, 5f, 12f, strokePaint)
                canvas.drawLine(11f, 6f, 5f, 12f, strokePaint)
                canvas.drawLine(11f, 18f, 5f, 12f, strokePaint)
            }
        }
        canvas.restore()
    }

    private fun drawArrowPair(canvas: Canvas, reversed: Boolean) {
        if (reversed) {
            canvas.save()
            canvas.scale(-1f, 1f, 12f, 12f)
        }
        path.reset()
        path.moveTo(4f, 6.5f); path.lineTo(11f, 12f); path.lineTo(4f, 17.5f); path.close()
        canvas.drawPath(path, fillPaint)
        path.reset()
        path.moveTo(12.5f, 6.5f); path.lineTo(19.5f, 12f); path.lineTo(12.5f, 17.5f); path.close()
        canvas.drawPath(path, fillPaint)
        if (reversed) canvas.restore()
    }
}
