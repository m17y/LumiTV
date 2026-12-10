package app.panda.tv.playback

import app.panda.tv.model.Json
import app.panda.tv.model.TimeRange
import kotlin.math.abs

private const val MIN_EPISODE_SECONDS = 300.0
private const val MAX_INTRO_START = 120.0
private const val MAX_INTRO_END = 210.0
private const val MIN_INTRO_LENGTH = 25.0
private const val CONFIRM_PLAY_SECONDS = 7.0

/** Collect a burst of viewer seeks, then wait for the viewer to keep watching at its destination. */
internal class OpeningSeek {
    private var pending: TimeRange? = null

    fun seek(from: Double, to: Double) {
        val start = pending?.takeIf { from in it.start..(it.end + CONFIRM_PLAY_SECONDS) }?.start ?: from
        pending = if (to > from && start in 0.0..MAX_INTRO_START && to <= MAX_INTRO_END) TimeRange(start, to) else null
    }

    fun confirm(position: Double): TimeRange? {
        val range = pending ?: return null
        if (position < range.end + CONFIRM_PLAY_SECONDS) return null
        pending = null
        return range.takeIf { it.end - it.start >= MIN_INTRO_LENGTH }
    }

    fun clear() { pending = null }
}

/** Only explicit playback actions contribute evidence. Automatic seeks never train this history. */
internal class ChapterHistory(private val read: () -> String?, private val write: (String) -> Unit) {
    private data class Observation(
        val series: String,
        val episode: Int,
        val duration: Double,
        val opening: TimeRange?,
        val closingLength: Double?,
    )

    fun recordOpening(series: String, episode: Int, duration: Double, range: TimeRange) {
        if (duration >= MIN_EPISODE_SECONDS && validOpening(range)) {
            save(Observation(series, episode, duration, range, null))
        }
    }

    fun recordClosing(series: String, episode: Int, duration: Double, length: Double) {
        if (duration >= MIN_EPISODE_SECONDS && validClosing(length)) {
            save(Observation(series, episode, duration, null, length))
        }
    }

    fun marks(series: String, episode: Int, duration: Double): ChapterMarks {
        if (duration < MIN_EPISODE_SECONDS) return ChapterMarks()
        val earlier = load().filter { it.series == series && it.episode < episode }.sortedByDescending { it.episode }
        val openings = matchingPair(earlier.filter { it.opening != null }, duration).mapNotNull { it.opening }
        val closings = matchingPair(earlier.filter { it.closingLength != null }, duration).mapNotNull { it.closingLength }
        val opening = if (openings.size == 2 && abs(openings[0].start - openings[1].start) <= 10.0 &&
            abs(openings[0].end - openings[1].end) <= 8.0) {
            TimeRange(openings.maxOf { it.start }, openings.minOf { it.end }).takeIf(::validOpening)
        } else null
        val closing = if (closings.size == 2 && abs(closings[0] - closings[1]) <= 8.0) duration - closings.min() else null
        return ChapterMarks(opening, closing?.takeIf { it >= (opening?.end ?: 0.0) })
    }

    private fun matchingPair(earlier: List<Observation>, duration: Double): List<Observation> {
        val pair = earlier.take(2)
        return pair.takeIf {
            it.size == 2 && it[0].episode == it[1].episode + 1 &&
                it.all { entry -> compatibleDuration(entry.duration, duration) } &&
                compatibleDuration(it[0].duration, it[1].duration)
        }.orEmpty()
    }

    private fun compatibleDuration(a: Double, b: Double) = abs(a - b) <= minOf(90.0, minOf(a, b) * 0.08)

    private fun save(entry: Observation) {
        val entries = load().toMutableList()
        val previous = entries.firstOrNull {
            it.series == entry.series && it.episode == entry.episode && abs(it.duration - entry.duration) <= 2.0
        }
        entries.removeAll { it.series == entry.series && it.episode == entry.episode }
        entries.add(entry.copy(opening = entry.opening ?: previous?.opening, closingLength = entry.closingLength ?: previous?.closingLength))
        write(Json.stringify(entries.takeLast(128).map {
            listOf(it.series, it.episode, it.duration, it.opening?.start, it.opening?.end, it.closingLength)
        }))
    }

    private fun load(): List<Observation> {
        val stored = read() ?: return emptyList()
        val rows = runCatching { Json.parse(stored) as? List<*> }.getOrNull() ?: return emptyList()
        return rows.takeLast(128).mapNotNull { row ->
            val fields = row as? List<*> ?: return@mapNotNull null
            if (fields.size != 6) return@mapNotNull null
            val series = fields[0] as? String ?: return@mapNotNull null
            val episode = (fields[1] as? Number)?.toInt()?.takeIf { it in 1..10_000 } ?: return@mapNotNull null
            val duration = (fields[2] as? Number)?.toDouble()?.takeIf { it.isFinite() && it >= MIN_EPISODE_SECONDS }
                ?: return@mapNotNull null
            val start = (fields[3] as? Number)?.toDouble()
            val end = (fields[4] as? Number)?.toDouble()
            val opening = if (start != null && end != null) TimeRange(start, end).takeIf(::validOpening) else null
            val closing = (fields[5] as? Number)?.toDouble()?.takeIf(::validClosing)
            Observation(series, episode, duration, opening, closing)
        }
    }

    private fun validOpening(range: TimeRange) = range.start in 0.0..MAX_INTRO_START &&
        range.end in (range.start + MIN_INTRO_LENGTH)..MAX_INTRO_END

    private fun validClosing(length: Double) = length in 15.0..150.0
}
