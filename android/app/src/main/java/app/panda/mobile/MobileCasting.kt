package app.panda.mobile

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import java.io.Closeable
import java.io.IOException
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

internal class MobileCasting(
    private val discover: () -> List<DlnaDevice>,
    private val dlna: Dlna,
    private val prepare: (DlnaDevice, String, String) -> PreparedCast,
) : Closeable {
    private var devices = emptyMap<String, DlnaDevice>()
    private var active: Session? = null

    @Volatile
    private var closed = false

    private class Session(val device: DlnaDevice, val media: PreparedCast) {
        val id: String = UUID.randomUUID().toString()
        var position = 0.0
        var paused = false
        var stoppedSince: Long? = null
        var statusFailures = 0

        fun snapshot(stopped: Boolean = false) = JsonObject().apply {
            addProperty("id", id)
            addProperty("name", device.name)
            addProperty("position", position)
            addProperty("paused", paused)
            addProperty("stopped", stopped)
        }
    }

    @Synchronized
    fun handle(action: String, payload: JsonObject): JsonObject {
        if (closed) throw IOException("Casting is unavailable")
        if (action == "discover") {
            devices = discover().associateBy { it.id }
            return JsonObject().apply {
                add("devices", JsonArray().apply {
                    devices.values.forEach { device -> add(JsonObject().apply {
                        addProperty("id", device.id)
                        addProperty("name", device.name)
                    }) }
                })
            }
        }
        if (action == "start") return start(payload)
        val session = active?.takeIf { it.id == payload.get("id")?.asString } ?: throw IOException("Cast ended")
        if (action == "stop") {
            session.position = runCatching { dlna.position(session.device) }.getOrNull() ?: session.position
            stop(session)
            return session.snapshot(stopped = true)
        }
        when (action) {
            "pause" -> { dlna.pause(session.device); session.paused = true }
            "play" -> { dlna.play(session.device); session.paused = false }
            "status" -> {
                val state = runCatching { dlna.state(session.device) }.getOrNull()
                val position = runCatching { dlna.position(session.device) }.getOrNull()
                session.statusFailures = if (state == null && position == null) session.statusFailures + 1 else 0
                // Some receivers report STOPPED briefly while opening the media.
                val now = System.nanoTime()
                if (state == "STOPPED" || state == "NO_MEDIA_PRESENT") {
                    if (session.stoppedSince == null) session.stoppedSince = now
                } else session.stoppedSince = null
                if (session.statusFailures >= 2 || (session.stoppedSince?.let { now - it > 5_000_000_000L } == true)) {
                    stop(session, sendStop = false)
                    return session.snapshot(stopped = true)
                }
                if (state == "PAUSED_PLAYBACK" || state == "PLAYING") session.paused = state == "PAUSED_PLAYBACK"
                if (position != null && state != "STOPPED" && state != "NO_MEDIA_PRESENT") session.position = position
            }
            else -> throw IllegalArgumentException("Invalid cast action")
        }
        return session.snapshot()
    }

    private fun start(payload: JsonObject): JsonObject {
        if (active != null) throw IOException("A cast is already playing")
        val device = devices[payload.get("deviceId")?.asString] ?: throw IOException("Receiver unavailable")
        val url = payload.get("url")?.asString ?: throw IllegalArgumentException("Missing media")
        val format = payload.get("format")?.asString ?: throw IllegalArgumentException("Missing format")
        val title = payload.get("title")?.asString.orEmpty().filterNot(Char::isISOControl).take(160)
        val position = payload.get("position")?.asDouble?.takeIf { it.isFinite() && it > 0 }?.toInt() ?: 0
        val session = Session(device, prepare(device, url, format))
        var loaded = false
        try {
            dlna.load(device, session.media.url, title, session.media.mime)
            loaded = true
            dlna.play(device)
            if (!session.media.fetched.await(8, TimeUnit.SECONDS)) throw IOException("Receiver did not request media")
            if (position > 0) {
                if (runCatching { dlna.seek(device, position) }.isSuccess) session.position = position.toDouble()
            }
            if (closed) throw IOException("Casting closed")
            active = session
            return session.snapshot().apply { addProperty("resumed", position == 0 || session.position > 0) }
        } catch (failure: Exception) {
            stop(session, sendStop = loaded)
            throw failure
        }
    }

    private fun stop(session: Session, sendStop: Boolean = true) {
        active = null
        session.media.close()
        if (sendStop) runCatching { dlna.stop(session.device) }
    }

    override fun close() {
        closed = true
        // The activity's destruction runs on the main thread. SOAP calls stay on a worker.
        Thread({ synchronized(this) { active?.let { stop(it) } } }, "panda-cast-close").apply {
            isDaemon = true
            start()
        }
    }
}

internal class PreparedCast(val url: String, val mime: String, val fetched: CountDownLatch, relay: Closeable) : Closeable by relay
