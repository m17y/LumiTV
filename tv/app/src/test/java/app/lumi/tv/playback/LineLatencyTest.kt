package app.lumi.tv.playback

import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URL

class LineLatencyTest {
    /**
     * 线路菜单上的数字是"这条线路自己答了多久"，不是整场搜索的总耗时。
     * 慢的那条必须明显慢，快的那条不能被带慢——否则观众没法靠这个数字挑线路。
     */
    @Test
    fun `each line reports how long its own catalogue took`() = runBlocking {
        val rules = admissionRules(listOf("a", "b"))
        val catalogue = admissionCatalogue(admissionMovie)
        val fetch = CatalogueFetcher { url, timeout ->
            if (URL(url).host.startsWith("b.")) delay(200)
            catalogue.getJson(url, timeout)
        }
        val service = PlaybackService({ rules }, WarmMediaCache(), fetch, searchGraceMs = 10L, betterPictureMs = 20L)

        val list = service.sources(admissionMovie, 1).list
        val fastMs = list.first { it.key == "a" }.elapsedMs ?: error("作答的线路必须带一个读数")
        val slowMs = list.first { it.key == "b" }.elapsedMs ?: error("作答的线路必须带一个读数")
        assertTrue("a fast line stays fast: $fastMs", fastMs < 200)
        assertTrue("a slow line carries its own wait: $slowMs", slowMs >= 200)
    }

    /** 只有真的被问过的线路才进菜单，也才有一个数字——不留 0 ms 的假读数。 */
    @Test
    fun `only lines that were actually asked appear with a reading`() = runBlocking {
        val rules = admissionRules(listOf("a"))
        val service = PlaybackService({ rules }, WarmMediaCache(), admissionCatalogue(admissionMovie), searchGraceMs = 10L, betterPictureMs = 20L)

        val list = service.sources(admissionMovie, 1).list
        assertTrue("only the enabled line is offered", list.map { it.key } == listOf("a"))
        assertTrue("the offered line carries a reading", list.single().elapsedMs != null)
    }
}
