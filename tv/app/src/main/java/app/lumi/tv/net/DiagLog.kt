package app.lumi.tv.net

import android.util.Log
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * In-memory diagnostic log shared by the TV box and phone shells.
 *
 * Logcat is invisible on a phone that is not plugged into a computer, and the failures worth
 * reporting — a source unreachable on cellular, a hijacked resolver, a refused TLS handshake —
 * happen exactly when running adb is not an option. Every network event therefore also lands in a
 * small ring buffer that the app can copy out of itself, so a bug report can carry evidence
 * instead of a description.
 *
 * Warnings get their own longer-lived ring. A single browse of the home page pushes enough
 * successful fetches through the main buffer to evict the very failure the user is reporting.
 */
object DiagLog {
    private const val MAX_ENTRIES = 800
    private const val MAX_ALERTS = 240
    private const val ALERTS_IN_DUMP = 40
    private const val MAX_MESSAGE_CHARS = 600
    private const val MAX_THREAD_CHARS = 14

    /** Logcat tag. The phone shell renames itself from LumiMobile. */
    @Volatile
    var tag: String = "LumiTV"

    /** Filled in by the host shell: app version, device, ABI. Read when a dump is taken. */
    @Volatile
    var deviceSummary: String = ""

    /** Filled in by the host shell: live transport description, called at dump time. */
    @Volatile
    var networkProvider: (() -> String)? = null

    private val startedAt = System.currentTimeMillis()
    private val entries = ArrayDeque<String>()
    private val alerts = ArrayDeque<String>()
    private val lock = Any()

    fun d(message: String) = write(Log.DEBUG, "D", message)

    fun i(message: String) = write(Log.INFO, "I", message)

    fun w(message: String) = write(Log.WARN, "W", message)

    fun clear() {
        synchronized(lock) {
            entries.clear()
            alerts.clear()
        }
    }

    fun size(): Int = synchronized(lock) { entries.size }

    private fun write(priority: Int, level: String, message: String) {
        val text = if (message.length > MAX_MESSAGE_CHARS) message.take(MAX_MESSAGE_CHARS) + "…" else message
        Log.println(priority, tag, text)
        val thread = Thread.currentThread().name.take(MAX_THREAD_CHARS)
        val line = "[${stamp()}] $level $thread: $text"
        synchronized(lock) {
            entries.addLast(line)
            while (entries.size > MAX_ENTRIES) entries.removeFirst()
            if (priority >= Log.WARN) {
                alerts.addLast(line)
                while (alerts.size > MAX_ALERTS) alerts.removeFirst()
            }
        }
    }

    /** Milliseconds since the log started; a chain of attempts is easier to time than to date. */
    private fun stamp(): String {
        val elapsed = System.currentTimeMillis() - startedAt
        return String.format(
            Locale.US,
            "%02d:%02d:%02d.%03d",
            elapsed / 3_600_000L,
            (elapsed / 60_000L) % 60L,
            (elapsed / 1_000L) % 60L,
            elapsed % 1_000L,
        )
    }

    private fun wallClock(): String =
        SimpleDateFormat("yyyy-MM-dd HH:mm:ss z", Locale.US).format(Date())

    /** Everything the buffer holds, with enough header context to read it without the device. */
    fun snapshot(limit: Int = MAX_ENTRIES, alertLimit: Int = ALERTS_IN_DUMP): String {
        val (all, allWarn) = synchronized(lock) { entries.toList() to alerts.toList() }
        val warn = if (alertLimit >= allWarn.size) allWarn else allWarn.subList(allWarn.size - alertLimit.coerceAtLeast(1), allWarn.size)
        val kept = if (limit >= all.size) all else all.subList(all.size - limit.coerceAtLeast(1), all.size)
        val dropped = all.size - kept.size
        val body = kept.joinToString("\n")
        val network = runCatching { networkProvider?.invoke() }.getOrNull()
        return buildString {
            appendLine("LumiTV 诊断日志")
            appendLine("生成时间: ${wallClock()}")
            if (deviceSummary.isNotEmpty()) appendLine("设备: $deviceSummary")
            if (!network.isNullOrEmpty()) appendLine("网络: $network")
            appendLine("记录条数: ${all.size} / $MAX_ENTRIES" + if (dropped > 0) "（更早的 $dropped 条未包含）" else "")
            if (warn.isNotEmpty()) {
                val hidden = allWarn.size - warn.size
                val scope = if (hidden > 0) "，仅显示最近 ${warn.size} 条" else ""
                appendLine("--- 失败与告警（共 ${allWarn.size} 条$scope）---")
                appendLine(warn.joinToString("\n"))
            }
            appendLine("--- 最近记录 ---")
            append(body.ifEmpty { "(无记录)" })
            appendLine()
        }
    }
}
