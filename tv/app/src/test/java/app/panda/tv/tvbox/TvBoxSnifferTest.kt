package app.panda.tv.tvbox

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class TvBoxSnifferTest {
    @Test
    fun usesTheResourcePathOrMimeRatherThanTheNestedParserQuery() {
        assertEquals("hls", TvBoxSniffer.mediaFormat("https://media.example.org/stream", "application/vnd.apple.mpegurl; charset=utf-8"))
        assertEquals("mp4", TvBoxSniffer.mediaFormat("https://media.example.org/signed/123", "video/mp4"))
        assertNull(TvBoxSniffer.mediaFormat("https://parser.example.org/?url=https://media.example.org/video.mp4"))
        assertEquals("https://media.example.org/video.mp4", TvBoxSniffer.normalize("Ksvideo-https://media.example.org/video.mp4"))
    }
}
