package app.lumi.tv.data

import app.lumi.tv.model.Json
import java.text.Normalizer
import java.util.Locale

/**
 * The same vocabulary and per-syllable matching rules as src/shared/title-search.ts, plus full
 * pinyin: a remote has no Chinese IME, so `kuangbiao` has to reach 狂飙 the same way `kb` does.
 *
 * Two bundled formats are understood. v1 is the desktop file (initials only, three columns);
 * v2 adds a fourth column of per-character readings, which is what this build ships.
 */
class TitleSearchIndex(dictionaryJson: String, titles: String) {
    private data class Entry(
        val title: String,
        val key: String,
        val variants: String,
        val full: String = "",
        val plain: String = "",
    )
    private data class Match(val score: Double, val offset: Int, val length: Int)
    private val ranges: List<Pair<Int, String>>
    private val variants: Map<String, String>
    private val entries: List<Entry>
    val generatedAt: String

    init {
        val dictionary = Json.parseObject(dictionaryJson)
        require((dictionary["version"] as? Number)?.toInt() == 1) { "Invalid initials dictionary" }
        ranges = Json.list(dictionary["ranges"]).map { raw ->
            val range = Json.list(raw)
            Pair((range[0] as Number).toInt(), range[1] as String)
        }
        variants = Json.row(dictionary["variants"]).mapValues { it.value as String }
        val lines = titles.lineSequence().iterator()
        require(lines.hasNext()) { "Invalid title vocabulary" }
        require(lines.next() in setOf(V1_HEADER, V2_HEADER)) { "Invalid title vocabulary" }
        generatedAt = if (lines.hasNext()) lines.next().removePrefix("# ") else ""
        entries = lines.asSequence().mapNotNull { line ->
            val parts = line.split('\t', limit = 4)
            when {
                parts.size == 4 && KEY.matches(parts[0]) && parts[3].isNotEmpty() -> {
                    val full = parts[2]
                    // A column carrying alternatives cannot be prefiltered by substring, so it
                    // keeps an empty plain field and takes the slower path instead.
                    val plain = if (full.indexOf(',') < 0) full.replace("|", "") else ""
                    Entry(parts[3], parts[0], parts[1], full, plain)
                }
                parts.size == 3 && KEY.matches(parts[0]) && parts[2].isNotEmpty() -> Entry(parts[2], parts[0], parts[1])
                else -> null
            }
        }.toList()
    }

    val size: Int get() = entries.size

    fun hints(input: String, limit: Int = 8): List<String> {
        return terms(input, limit)
    }

    private fun characterLetters(character: String): String {
        if (ASCII.matches(character)) return character.lowercase(Locale.ROOT)
        val code = Character.codePointAt(character, 0)
        variants[code.toString()]?.let { return it }
        for ((start, letters) in ranges) {
            val offset = code - start
            if (offset >= 0 && offset < letters.length) return letters[offset].toString()
        }
        return "?"
    }

    private fun variantExpression(query: String) = Regex(
        "(?:^|\\|)" + query.map { "[^|]*$it[^|]*" }.joinToString("\\|") + "(?=\\||$)",
    )

    private fun match(entry: Entry, query: String, expression: Regex): Match? {
        var offset = entry.key.indexOf(query)
        var alternate = false
        if (offset < 0 && entry.variants.isNotEmpty()) {
            val found = expression.find(entry.variants)
            if (found != null) {
                offset = entry.variants.take(found.range.first).count { it == '|' } + if (found.value.startsWith('|')) 1 else 0
                alternate = true
            }
        }
        if (offset < 0) return null
        val exact = offset == 0 && entry.key.length == query.length
        val base = if (exact) 0 else if (offset == 0) 10 else 40 + offset
        return Match(base + (if (alternate) 2 else 0) + (entry.key.length - query.length) / 1000.0, offset, query.length)
    }

    /**
     * Walks readings syllable by syllable. A match has to start on a character boundary but may
     * stop inside one, which is what typing `kuangbi` for 狂飙 means. Recursion is bounded by the
     * syllable count and alternatives never leave their own character, so no Cartesian product.
     */
    private fun consume(syllables: List<List<String>>, syl: Int, at: Int, query: String): Pair<Int, Boolean>? {
        if (at == query.length) return syl to false
        if (syl >= syllables.size) return null
        for ((index, alternative) in syllables[syl].withIndex()) {
            if (alternative.isEmpty()) continue
            val rest = query.length - at
            if (alternative.length <= rest && query.regionMatches(at, alternative, 0, alternative.length)) {
                val found = consume(syllables, syl + 1, at + alternative.length, query)
                if (found != null) return found.first to (found.second || index > 0)
            }
            if (rest < alternative.length && alternative.regionMatches(0, query, at, rest)) {
                return (syl + 1) to (index > 0)
            }
        }
        return null
    }

    private fun fullMatch(entry: Entry, query: String): Match? {
        if (entry.full.isEmpty()) return null
        if (entry.plain.isNotEmpty() && !entry.plain.contains(query)) return null
        val syllables = entry.full.split('|').map { it.split(',') }
        for (start in syllables.indices) {
            val end = consume(syllables, start, 0, query) ?: continue
            val exact = start == 0 && end.first == syllables.size
            val base = if (exact) 1.0 else if (start == 0) 12.0 else 42.0 + start
            val letters = syllables.sumOf { it[0].length }
            return Match(base + (if (end.second) 2.0 else 0.0) + (letters - query.length) / 1000.0, start, end.first - start)
        }
        return null
    }

    fun score(title: String, query: String): Double {
        val characters = titleCharacters(title)
        val plain = characters.joinToString("").lowercase(Locale.ROOT)
        val literal = titleCharacters(query).joinToString("").lowercase(Locale.ROOT)
        if (literal.isNotEmpty() && plain.contains(literal)) return if (plain == literal) -2.0 else -1.0
        val initials = initialQuery(query)
        if (initials != null) {
            val letters = characters.map(::characterLetters)
            val key = letters.joinToString("") { it.take(1) }
            val matched = match(Entry(title, key, letters.joinToString("|")), initials, variantExpression(initials))
            if (matched != null) return matched.score
        }
        // Full pinyin can only be scored against a title the index already knows, because this
        // build ships no syllable dictionary; that is exactly the title the search is after.
        val full = fullQuery(query) ?: return Double.POSITIVE_INFINITY
        val entry = byTitle[plain] ?: return Double.POSITIVE_INFINITY
        return fullMatch(entry, full)?.score ?: Double.POSITIVE_INFINITY
    }

    fun terms(input: String, limit: Int = 6): List<String> {
        val initials = initialQuery(input)
        val full = fullQuery(input)
        if (initials == null && full == null) return emptyList()
        val expression = initials?.let(::variantExpression)
        val found = entries.mapNotNull { entry ->
            val byInitials = if (initials != null && expression != null) match(entry, initials, expression) else null
            if (byInitials != null) return@mapNotNull Triple(entry, byInitials, false)
            val byReading = if (full != null) fullMatch(entry, full) else null
            byReading?.let { Triple(entry, it, true) }
        }.sortedBy { it.second.score }
        val terms = LinkedHashSet<String>()
        for ((entry, match, byReading) in found) {
            // Initials name a slice of a longer title (`kb` -> 狂飙), while a reading names the
            // whole title: half a syllable like `kuang` would otherwise offer 狂, a word nobody
            // can search for.
            val term = if (byReading) entry.title else titleCharacters(entry.title).drop(match.offset).take(match.length).joinToString("")
            if (term.any { it.code in 0x3400..0x9FFF || it.code in 0xF900..0xFAFF }) terms.add(term)
            if (terms.size >= limit) break
        }
        return terms.toList()
    }

    /** Titles repeat across catalogues; the last entry wins, matching the initials column. */
    private val byTitle: Map<String, Entry> by lazy {
        entries.associateBy { titleCharacters(it.title).joinToString("").lowercase(Locale.ROOT) }
    }

    companion object {
        fun suggestedSubjectIds(value: Any?): List<String> {
            val ids = LinkedHashSet<String>()
            for (raw in Json.list(value)) {
                val item = Json.row(raw)
                val link = item["url"] as? String ?: continue
                if (item["type"] != "movie") continue
                try {
                    val url = java.net.URI(link)
                    val id = SUBJECT_PATH.matchEntire(url.path.orEmpty())?.groupValues?.get(1) ?: continue
                    if ((item["id"] == null || item["id"] == id) && url.scheme?.lowercase(Locale.ROOT) == "https" && url.host?.lowercase(Locale.ROOT) == "movie.douban.com" && url.userInfo.isNullOrEmpty()) ids.add(id)
                } catch (_: Exception) { /* Ignore invalid identity hints. */ }
                if (ids.size >= 8) break
            }
            return ids.toList()
        }

        private const val V1_HEADER = "# Lumi title index v1"
        private const val V2_HEADER = "# Lumi title index v2"
        private val SUBJECT_PATH = Regex("^/subject/(\\d{1,16})/?$")
        private val KEY = Regex("^[a-z0-9]{2,160}$")
        private val ASCII = Regex("^[a-z0-9]$", RegexOption.IGNORE_CASE)
        private val INITIALS_QUERY = Regex("^[a-z][a-z0-9]{1,31}$")
        private val INVISIBLE = Regex("[\\u200B-\\u200F\\u202A-\\u202E\\u2060\\uFEFF]")

        fun initialQuery(value: String): String? {
            val query = Normalizer.normalize(value, Normalizer.Form.NFKC).replace(Regex("\\s+"), "").lowercase(Locale.ROOT)
            return query.takeIf { INITIALS_QUERY.matches(it) }
        }

        /** ü is spelled v, the only form a remote keypad can produce. */
        fun fullQuery(value: String): String? {
            val normalized = Normalizer.normalize(value, Normalizer.Form.NFKC).lowercase(Locale.ROOT)
            val letters = StringBuilder()
            for (character in normalized) {
                when {
                    character in 'a'..'z' || character in '0'..'9' -> letters.append(character)
                    character == 'ü' -> letters.append('v')
                }
            }
            return letters.toString().takeIf { it.length in 2..64 }
        }

        fun titleCharacters(title: String): List<String> {
            val normalized = INVISIBLE.replace(Normalizer.normalize(title, Normalizer.Form.NFKC), "")
            val characters = ArrayList<String>()
            var at = 0
            while (at < normalized.length) {
                val code = Character.codePointAt(normalized, at)
                val size = Character.charCount(code)
                if (Character.isLetterOrDigit(code)) characters.add(normalized.substring(at, at + size))
                at += size
            }
            return characters
        }
    }
}
