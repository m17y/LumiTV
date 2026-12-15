package app.lumi.tv.playback

import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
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
            if (URL(url).host.startsWith("b.")) delay(400)
            catalogue.getJson(url, timeout)
        }
        val service = PlaybackService({ rules }, WarmMediaCache(), fetch, searchGraceMs = 10L, betterPictureMs = 20L)

        // 等所有线路都答完再读：这一条验的是"每条线路自己的读数"，不是搜索的抢跑策略。
        val list = service.sources(admissionMovie, 1, complete = true).list
        assertEquals("both routes offered", listOf("a", "b"), list.map { it.key })
        val fastMs = list.first { it.key == "a" }.elapsedMs
        val slowMs = list.first { it.key == "b" }.elapsedMs
        assertNotNull("asked line reports its own time", fastMs)
        assertNotNull("asked line reports its own time", slowMs)
        // 慢的那条至少背着自己那 400 ms；快的那条不能被它拖慢——机器再慢，两条也是一起慢，
        // 所以比的是彼此，而不是一个绝对毫秒数。
        assertTrue("slow line carries its wait: slow=$slowMs", slowMs!! >= 400)
        assertTrue("fast line is not charged for the slow one: fast=$fastMs slow=$slowMs", fastMs!! < slowMs!!)
    }

    /** 只有真的被问过的线路才进菜单，也才有一个数字——不留 0 ms 的假读数。 */
    @Test
    fun `only lines that were actually asked appear with a reading`() = runBlocking {
        val rules = admissionRules(listOf("a"))
        val service = PlaybackService({ rules }, WarmMediaCache(), admissionCatalogue(admissionMovie), searchGraceMs = 10L, betterPictureMs = 20L)

        val list = service.sources(admissionMovie, 1, complete = true).list
        assertEquals("only the enabled line is offered", listOf("a"), list.map { it.key })
        assertNotNull("the offered line carries a reading", list.single().elapsedMs)
    }
}
