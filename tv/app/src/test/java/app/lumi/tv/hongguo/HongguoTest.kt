package app.lumi.tv.hongguo

import app.lumi.tv.model.Json
import app.lumi.tv.model.Quality
import app.lumi.tv.model.StateAction
import app.lumi.tv.state.UserStore
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.file.Files
import java.util.Arrays
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

class HongguoTest {
    private fun page(loaderData: Any?): String =
        "<html><body><script>window._ROUTER_DATA = " +
            Json.stringify(mapOf("loaderData" to loaderData, "errors" to null)) +
            ";</script></body></html>"

    private val catalog = page(mapOf(
        "category_$" to mapOf(
            "pagination" to mapOf("total" to 800, "pageNum" to 2, "pageSize" to 24, "totalPages" to 34),
            "recommendList" to listOf(
                mapOf(
                    "series_id" to "7716027118269778969", "series_name" to "闪婚老公动了心",
                    "series_cover" to "https://p3-novel.byteimg.com/novel-pic/ac13.image",
                    "series_intro" to "为了让病中的爷爷安心…",
                    "tags" to listOf("爱情", "都市爱情", "先婚后爱"),
                    "episode_cnt" to 84, "accessible_episode_cnt" to 3, "rating" to 9.4,
                ),
                mapOf("series_id" to "", "series_name" to "没有 id 的行会被丢掉"),
                mapOf("series_id" to "7530119479875882009", "series_name" to "第二部", "episode_cnt" to 53),
            ),
        ),
    ))

    private val detailHtml = page(mapOf(
        "detail_page" to mapOf(
            "seriesDetail" to mapOf(
                "series_id" to "7628202881140657177", "series_name" to "万妖图录传第二季",
                "series_cover" to "https://p3.example/cover.image", "series_intro" to "姜月初一朝醒来…",
                "tags" to listOf("玄幻", "时空穿梭"), "episode_cnt" to 53, "accessible_episode_cnt" to 3,
                "vid_list" to listOf("v1_yX1bhWnZAx24XdXfgde0osHJbC8", "v1_bKO6Odt-f4f5eBSrP_lc9e1Xcvo", "bad-id"),
            ),
            "seriesSocialInfo" to mapOf("rating" to 9),
        ),
    ))

    @Test
    fun `router payload is found even with scripts after it`() {
        val data = Hongguo.routerData(catalog)
        assertTrue(data.containsKey("loaderData"))
        assertEquals(emptyMap<String, Any?>(), Hongguo.routerData("<html>no data here</html>"))
        assertEquals(emptyMap<String, Any?>(), Hongguo.routerData("<script>window._ROUTER_DATA = {broken;</script>"))
    }

    @Test
    fun `category page skips rows without an id and reads pagination`() {
        val list = Hongguo.parseList(catalog)
        assertEquals(listOf("闪婚老公动了心", "第二部"), list.series.map { it.title })
        assertEquals("7716027118269778969", list.series[0].id)
        assertEquals(84, list.series[0].episodes)
        assertEquals(3, list.series[0].freeEpisodes)
        assertEquals(9.4, list.series[0].rating, 0.0001)
        assertEquals(listOf("爱情", "都市爱情", "先婚后爱"), list.series[0].tags)
        assertEquals(2, list.page)
        assertEquals(34, list.totalPages)
        assertEquals(800, list.total)
    }

    @Test
    fun `preview addresses are built only for real video ids`() {
        assertEquals(
            "https://hongguoduanju.com/video/public/v1_yX1bhWnZAx24XdXfgde0osHJbC8/360p.mp4",
            Hongguo.previewUrl("v1_yX1bhWnZAx24XdXfgde0osHJbC8"),
        )
        assertEquals("", Hongguo.previewUrl("javascript:alert(1)"))
        assertEquals("", Hongguo.previewUrl(""))
    }

    @Test
    fun `detail lists the episodes the page hands out and drops junk ids`() {
        val parsed = Hongguo.parseDetail(detailHtml)
        assertEquals("万妖图录传第二季", parsed.series.title)
        assertEquals(listOf(1, 2), parsed.previews.map { it.episode })
        assertTrue(parsed.previews[0].url.contains("/v1_yX1bhWnZAx24XdXfgde0osHJbC8/360p.mp4"))
        assertEquals(9.0, parsed.series.rating, 0.0001)
    }

    @Test
    fun `detail page without a series throws`() {
        try {
            Hongguo.parseDetail(page(mapOf("detail_page" to emptyMap<String, Any?>())))
            fail("should throw")
        } catch (error: HongguoError) {
            assertTrue(error.message.orEmpty().contains("读不出"))
        }
    }

    @Test
    fun `category keys stay inside the known set and URLs are built`() {
        assertEquals("https://hongguoduanju.com/category/comic-drama?page=3", Hongguo.listUrl("comic-drama", 3))
        assertEquals("https://hongguoduanju.com/category/real-drama", Hongguo.listUrl("real-drama"))
        assertEquals("https://hongguoduanju.com/category/real-drama", Hongguo.listUrl("../../etc/passwd"))
        assertEquals("https://hongguoduanju.com/detail?series_id=123", Hongguo.detailUrl("123"))
    }

    private fun stream(height: Int, extra: Map<String, Any?> = emptyMap()): Map<String, Any?> = mapOf(
        "height" to height, "definition" to "${'$'}{height}p", "url" to "https://example.test/$height.mp4",
        "protected" to true, "encryption" to "cenc-aes-ctr",
    ) + extra

    @Test
    fun `pickStream takes the best ordinary mp4 not above the target`() {
        val streams = listOf(
            stream(360), stream(480), stream(540), stream(720), stream(1080),
            stream(1080, mapOf("hls" to true, "url" to "https://example.test/master.m3u8")),
            mapOf("height" to 1080, "definition" to "1080p"),
        )
        assertEquals(720, Hongguo.pickStream(streams, Quality.Q720P)?.get("height"))
        assertEquals(1080, Hongguo.pickStream(streams, Quality.Q1080P)?.get("height"))
        assertEquals(480, Hongguo.pickStream(streams, Quality.Q480P)?.get("height"))
        assertEquals(1080, Hongguo.pickStream(streams, Quality.Q4K)?.get("height"))
        assertNull(Hongguo.pickStream(listOf(streams[5]), Quality.Q720P))
        assertNull(Hongguo.pickStream(listOf(mapOf("height" to 1080)), Quality.Q720P))
    }

    @Test
    fun `pickStream prefers the definition tier over the portrait pixel height`() {
        // 真实接口给的竖屏流：definition=720p 的 height 是 1280。
        val streams = listOf(stream(640), stream(854), stream(960), stream(1280), stream(1920))
            .mapIndexed { index, row -> row + mapOf("definition" to listOf("360p", "480p", "540p", "720p", "1080p")[index]) }
        assertEquals("720p", Hongguo.pickStream(streams, Quality.Q720P)?.get("definition"))
        assertEquals("1080p", Hongguo.pickStream(streams, Quality.Q1080P)?.get("definition"))
        assertEquals("480p", Hongguo.pickStream(streams, Quality.Q480P)?.get("definition"))
    }

    // ---- CENC ----

    private fun cat(vararg parts: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        for (part in parts) out.write(part)
        return out.toByteArray()
    }

    private fun ints(vararg values: Int): ByteArray {
        val buffer = ByteBuffer.allocate(values.size * 4)
        for (value in values) buffer.putInt(value)
        return buffer.array()
    }

    private fun box(type: String, body: ByteArray): ByteArray =
        cat(ints(8 + body.size), type.toByteArray(Charsets.ISO_8859_1), body)

    private fun fullBox(version: Int, flags: Int, body: ByteArray): ByteArray =
        cat(ints((version shl 24) or flags), body)

    private fun encryptedMp4(
        key: ByteArray,
        ivs: List<ByteArray>,
        plainSamples: List<ByteArray>,
        original: String = "hvc1",
    ): Pair<ByteArray, List<ByteArray>> {
        val tenc = box(
            "tenc",
            fullBox(0, 0, cat(byteArrayOf(0, 0, 1, 8), ByteArray(16) { 0xab.toByte() })),
        )
        val schi = box("schi", tenc)
        val schm = box("schm", fullBox(0, 0, cat("cenc".toByteArray(Charsets.ISO_8859_1), ByteArray(4))))
        val frma = box("frma", original.toByteArray(Charsets.ISO_8859_1))
        val sinf = box("sinf", cat(frma, schm, schi))
        val entry = box("encv", cat(ByteArray(78), sinf))
        val stsd = box("stsd", fullBox(0, 0, cat(ints(1), entry)))
        val sizes = plainSamples.map { ints(it.size) }.toTypedArray()
        val stsz = box("stsz", fullBox(0, 0, cat(ByteArray(4), ints(plainSamples.size), *sizes)))
        val stsc = box("stsc", fullBox(0, 0, cat(ints(1), ints(1, plainSamples.size, 1))))
        val senc = box("senc", fullBox(0, 0, cat(ints(plainSamples.size), *ivs.toTypedArray())))
        val stco = box("stco", fullBox(0, 0, cat(ints(1), ByteArray(4))))
        val stbl = box("stbl", cat(stsd, stsz, stsc, stco, senc))
        val moov = box("moov", box("trak", box("mdia", box("minf", stbl))))
        val cipher = ivs.mapIndexed { index, iv ->
            val block = ByteArray(16)
            System.arraycopy(iv, 0, block, 0, iv.size)
            val c = Cipher.getInstance("AES/CTR/NoPadding")
            c.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), IvParameterSpec(block))
            c.doFinal(plainSamples[index])
        }
        val mdat = box("mdat", cat(*cipher.toTypedArray()))
        val file = cat(moov, mdat)
        val at = indexOf(file, "stco".toByteArray(Charsets.ISO_8859_1))
        ByteBuffer.wrap(file).putInt(at + 12, moov.size + 8)
        return file to cipher
    }

    private fun indexOf(haystack: ByteArray, needle: ByteArray): Int {
        outer@ for (i in 0..haystack.size - needle.size) {
            for (j in needle.indices) if (haystack[i + j] != needle[j]) continue@outer
            return i
        }
        return -1
    }

    private fun hex(text: String): ByteArray =
        text.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

    @Test
    fun `cenc decrypts samples by senc iv and restores the plain mp4 boxes`() {
        val key = hex("00112233445566778899aabbccddeeff")
        val ivs = listOf(hex("0001020304050607"), hex("08090a0b0c0d0e0f"))
        val plain = listOf(ByteArray(64) { 0x11 }, ByteArray(40) { 0x22 })
        val (file, cipher) = encryptedMp4(key, ivs, plain)
        val out = HongguoCenc.decryptCencMp4(file, "00112233445566778899aabbccddeeff")
        assertFalse(contains(out, "encv".toByteArray()))
        assertFalse(contains(out, "senc".toByteArray()))
        assertFalse(contains(out, "sinf".toByteArray()))
        assertFalse(contains(out, cipher[0]))
        assertTrue(contains(out, plain[0]))
        assertTrue(contains(out, plain[1]))
        assertTrue(contains(out, "hvc1".toByteArray()))
    }

    private fun contains(haystack: ByteArray, needle: ByteArray): Boolean = indexOf(haystack, needle) >= 0

    @Test
    fun `cenc rejects an unknown key or a file with no encrypted track`() {
        val key = hex("00112233445566778899aabbccddeeff")
        val (file, _) = encryptedMp4(key, listOf(ByteArray(8)), listOf(ByteArray(16)))
        try {
            HongguoCenc.decryptCencMp4(file, "not-a-key")
            fail("should throw")
        } catch (_: Exception) {
        }
        try {
            HongguoCenc.decryptCencMp4("不是 MP4".toByteArray(), "00112233445566778899aabbccddeeff")
            fail("should throw")
        } catch (_: Exception) {
        }
    }

    @Test
    fun `hongguoExperimental setting round-trips through the user store`() {
        val dir = Files.createTempDirectory("lumi-tv-hongguo-").toFile()
        val file = File(dir, "user-state.json")
        val store = UserStore(file)
        assertFalse(store.get().settings.hongguoExperimental)
        store.dispatch(StateAction.UpdateSettings(hongguoExperimental = true))
        assertTrue(store.get().settings.hongguoExperimental)
        assertTrue(UserStore(file).get().settings.hongguoExperimental)
        assertTrue(file.readText().contains("\"hongguoExperimental\":true"))
    }
}
