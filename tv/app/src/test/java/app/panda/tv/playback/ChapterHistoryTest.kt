package app.panda.tv.playback

import app.panda.tv.model.TimeRange
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ChapterHistoryTest {
    private var stored: String? = null
    private fun history() = ChapterHistory(read = { stored }, write = { stored = it })

    @Test fun learnsEachBoundaryFromTwoDifferentEpisodesAndPersistsIt() {
        val history = history()
        history.recordOpening("line", 1, 1400.0, TimeRange(3.0, 72.0))
        history.recordClosing("line", 1, 1400.0, 65.0)
        history.recordOpening("line", 1, 1400.0, TimeRange(3.0, 68.0))
        assertEquals(ChapterMarks(), history.marks("line", 2, 1406.0))

        history.recordOpening("line", 2, 1406.0, TimeRange(5.0, 71.0))
        assertEquals(ChapterMarks(TimeRange(5.0, 68.0)), history.marks("line", 3, 1413.0))
        history.recordClosing("line", 2, 1406.0, 60.0)

        assertEquals(ChapterMarks(TimeRange(5.0, 68.0), 1353.0), history().marks("line", 3, 1413.0))
        assertEquals(ChapterMarks(), history.marks("other-line", 3, 1413.0))
        assertEquals(ChapterMarks(), history.marks("line", 3, 1000.0))
        assertEquals(ChapterMarks(), history.marks("line", 1, 1400.0))
    }

    @Test fun rejectsInconsistentOrNonconsecutiveEvidence() {
        val history = history()
        for (ep in listOf(1, 3)) {
            history.recordOpening("line", ep, 1400.0, TimeRange(1.0, 80.0))
            history.recordClosing("line", ep, 1400.0, 60.0)
        }
        assertEquals(ChapterMarks(), history.marks("line", 4, 1400.0))
        history.recordOpening("line", 4, 1400.0, TimeRange(2.0, 101.0))
        history.recordClosing("line", 4, 1400.0, 90.0)
        assertEquals(ChapterMarks(), history.marks("line", 5, 1400.0))
    }

    @Test fun waitsForPlaybackAfterForwardSeekingAndDiscardsRewoundSeeks() {
        val seek = OpeningSeek()
        seek.seek(3.0, 33.0)
        seek.seek(34.0, 63.0)
        assertNull(seek.confirm(69.5))
        assertEquals(TimeRange(3.0, 63.0), seek.confirm(70.0))
        assertNull(seek.confirm(70.1))

        seek.seek(2.0, 42.0)
        seek.seek(42.0, 2.0)
        assertNull(seek.confirm(49.0))

        seek.seek(1.0, 11.0)
        assertNull(seek.confirm(18.0))
    }
}
