package app.panda.tv.tvbox

import org.junit.Assert.assertEquals
import org.junit.Test

class TvBoxRouteDedupTest {
    @Test
    fun `subrepository aliases keep the first title and preserve distinct queries`() {
        val parsed = TvBoxConfigParser.parseJsonText(
            """{"urls":[{"name":"First","url":"https://REPO.example.org:443/child.json#one"},
                {"name":"Duplicate","url":"https://repo.example.org/child.json#two"},
                {"name":"Alternate","url":"https://repo.example.org/child.json?profile=other"}]}""",
            "https://repo.example.org/root.json",
        ) as ParsedTvBoxPayload.MultiRepo
        assertEquals(listOf("First", "Alternate"), parsed.subRoutes.map { it.name })
    }

    @Test
    fun `first enabled route owns equivalent CMS sites but different headers remain searchable`() {
        val first = TvBoxSite("first", "First", 1, "https://CMS.example.org:443/api.php/provide/vod/?ac=detail", headers = mapOf("Referer" to "a"))
        val duplicate = first.copy(key = "duplicate", name = "Copy", api = "https://cms.example.org/api.php/provide/vod/", headers = mapOf("referer" to "a"))
        val other = duplicate.copy(key = "other", headers = mapOf("referer" to "b"))
        val roots = listOf(
            TvBoxConfig("https://one.example.org/tv.json", sites = listOf(first)),
            TvBoxConfig("https://two.example.org/tv.json", sites = listOf(duplicate, other)),
        )
        val merged = uniqueTvBoxSites(roots) { _, _ -> null }
        assertEquals(listOf(listOf("first"), listOf("other")), merged.map { config -> config.sites.map { it.key } })
        assertEquals(listOf("duplicate", "other"), uniqueTvBoxSites(roots.reversed()) { _, _ -> null }
            .flatMap { it.sites.map(TvBoxSite::key) })
    }

    @Test
    fun `shared jars only merge when approved behavior matches`() {
        val first = TvBoxConfig("https://one.example.org/tv.json", spider = "https://repo.example.org/spider.jar",
            sites = listOf(TvBoxSite("one", "One", 3, "csp_Test", ext = "same")))
        val second = first.copy(pluginScope = "second", sites = listOf(first.sites.first().copy(key = "two", name = "Two")))
        val configs = listOf(first, second)
        val approved = SpiderJarTrust.Approval("a".repeat(64), false)
        assertEquals(1, uniqueTvBoxSites(configs) { _, _ -> approved }.size)
        assertEquals(2, uniqueTvBoxSites(configs) { scope, _ -> approved.takeIf { scope == "second" } }.size)
        assertEquals(2, uniqueTvBoxSites(configs) { scope, _ -> approved.copy(shareCloud = scope == "second") }.size)
    }

    @Test
    fun `parser names root jars and VIP flags keep distinct routes searchable`() {
        val first = TvBoxConfig("https://one.example.org/tv.json", spider = "https://repo.example.org/parse.jar",
            sites = listOf(TvBoxSite("one", "One", 1, "https://cms.example.org/api.php/provide/vod/")),
            parses = listOf(TvBoxParse("First", 3, "https://parse.example.org/")), flags = listOf("youku"))
        val second = first.copy(sourceUrl = "https://two.example.org/tv.json",
            sites = listOf(first.sites.first().copy(key = "two", name = "Two")))
        val approved = SpiderJarTrust.Approval("a".repeat(64), false)
        assertEquals(1, uniqueTvBoxSites(listOf(first, second)) { _, _ -> approved }.size)
        listOf(second.copy(spider = "https://repo.example.org/other.jar"),
            second.copy(parses = listOf(second.parses.first().copy(name = "Other"))),
            second.copy(flags = listOf("iqiyi"))).forEach { distinct ->
            assertEquals(2, uniqueTvBoxSites(listOf(first, distinct)) { _, _ -> approved }.size)
        }
    }
}
