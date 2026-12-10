package app.lumi.tv.playback

import kotlinx.coroutines.CancellationException
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Request
import okhttp3.Response
import okio.Timeout
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger

class MediaRequestCancellationTest {
    @Test fun `cancel disconnects registered requests once and closes a late response`() {
        val cancellation = MediaRequestCancellation()
        val disconnected = AtomicInteger()
        val (response, stream) = admissionResponse("https://a.example.org/first.ts", disconnected = disconnected)
        cancellation.trackResponse(response)
        cancellation.cancel(); cancellation.cancel()
        assertTrue(stream.closed); assertEquals(1, disconnected.get())
        val (late, lateStream) = admissionResponse("https://a.example.org/late.ts")
        val result = runCatching { cancellation.trackResponse(late) }
        assertTrue(result.exceptionOrNull() is CancellationException)
        assertTrue(lateStream.closed)
    }
    @Test fun `one failed disconnect does not skip the remaining request releases`() {
        val cancellation = MediaRequestCancellation()
        // A call whose cancellation throws, standing in for a connection already torn down.
        val bad = object : Call {
            override fun request(): Request = Request.Builder().url("https://a.example.org/first.ts").build()
            override fun execute(): Response = throw UnsupportedOperationException("not executed")
            override fun enqueue(responseCallback: Callback) = throw UnsupportedOperationException("not executed")
            override fun cancel() = throw IllegalStateException("Already disconnected")
            override fun isExecuted(): Boolean = false
            override fun isCanceled(): Boolean = false
            override fun timeout(): Timeout = Timeout.NONE
            override fun clone(): Call = this
        }
        cancellation.trackConnection(bad)
        val (response, stream) = admissionResponse("https://b.example.org/first.ts")
        cancellation.trackResponse(response)
        cancellation.cancel()
        assertTrue(cancellation.cancelled)
        assertTrue(stream.closed)
    }
}
