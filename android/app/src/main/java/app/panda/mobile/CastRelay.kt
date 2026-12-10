package app.panda.mobile

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.io.Closeable
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.UUID
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

internal class CastRelay(local: InetAddress, peer: InetAddress, serve: (Socket) -> Unit) : Closeable {
    private val server = ServerSocket(0, 16, local)
    private val clients = ConcurrentHashMap.newKeySet<Socket>()
    private val workers = ThreadPoolExecutor(6, 6, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(12)) { runnable ->
        Thread(runnable, "panda-cast-media").apply { isDaemon = true }
    }
    val origin = "http://${local.hostAddress}:${server.localPort}"

    init {
        Thread({
            while (!server.isClosed) {
                val client = try {
                    server.accept()
                } catch (_: IOException) {
                    break
                }
                if (client.inetAddress != peer) {
                    client.closeQuietly()
                    continue
                }
                clients.add(client)
                try {
                    workers.execute {
                        try {
                            client.use { serve(it) }
                        } catch (_: Exception) {
                            // Receivers cancel requests when seeking or leaving a stream.
                        } finally {
                            clients.remove(client)
                        }
                    }
                } catch (_: RejectedExecutionException) {
                    clients.remove(client)
                    client.closeQuietly()
                }
            }
        }, "panda-cast-listener").apply { isDaemon = true }.start()
    }

    override fun close() {
        runCatching { server.close() }
        workers.shutdownNow()
        clients.forEach { it.closeQuietly() }
        clients.clear()
    }

    private fun Socket.closeQuietly() {
        runCatching { close() }
    }
}

internal class CastMedia(
    source: HttpUrl,
    val mime: String,
    hls: String?,
    playlist: (HttpUrl) -> String?,
    segment: (String) -> HttpUrl?,
) {
    private val prefix = "/play/${UUID.randomUUID()}"
    val path = "$prefix/video.${if (hls == null) "mp4" else "m3u8"}"
    val resources: Map<String, HttpUrl>
    val videoPaths: Set<String>
    val playlists: Map<String, ByteArray>

    init {
        val addresses = linkedMapOf<String, HttpUrl>()
        val video = mutableSetOf<String>()
        val manifests = linkedMapOf<String, ByteArray>()
        if (hls == null) {
            addresses[path] = source
            video.add(path)
        } else {
            val mediaPaths = mutableMapOf<HttpUrl, String>()
            val playlistPaths = mutableMapOf<Pair<HttpUrl, Boolean>, String>()
            var nextPath = 0

            fun rewrite(text: String, depth: Int, mainVideo: Boolean): ByteArray {
                if (depth >= 4) throw IOException("Too many nested playlists")
                fun map(reference: String, fallback: String, isVideo: Boolean): String {
                    val childUrl = reference.toHttpUrlOrNull()?.takeIf { fallback == "ts" || fallback == "m3u8" }
                    val child = childUrl?.let(playlist)
                    if (childUrl != null && child != null) {
                        return playlistPaths.getOrPut(childUrl to isVideo) {
                            val childPath = "$prefix/${nextPath++}.m3u8"
                            manifests[childPath] = rewrite(child, depth + 1, isVideo)
                            childPath
                        }
                    }
                    val url = segment(reference) ?: throw IOException("Unsupported playlist reference")
                    val mapped = mediaPaths.getOrPut(url) {
                        val original = url.queryParameter("u")?.let(LocalProxyServer::decodeBase64Url)
                        val extension = original?.substringBefore('?')?.substringBefore('#')?.substringAfterLast('.', "")
                            ?.lowercase()?.takeIf { it in MEDIA_EXTENSIONS } ?: fallback
                        "$prefix/${nextPath++}.$extension".also { addresses[it] = url }
                    }
                    if (isVideo) video.add(mapped)
                    return mapped
                }
                return text.lineSequence().joinToString("\n") { raw ->
                    val line = raw.trim()
                    when {
                        line.isEmpty() -> line
                        line.startsWith('#') -> URI_ATTRIBUTE.replace(line) { match ->
                            val fallback = when {
                                line.startsWith("#EXT-X-KEY:") || line.startsWith("#EXT-X-SESSION-KEY:") -> "key"
                                line.startsWith("#EXT-X-MEDIA:") -> "m3u8"
                                else -> "mp4"
                            }
                            "${match.groupValues[1]}URI=\"${map(match.groupValues[2], fallback, false)}\""
                        }
                        else -> map(line, "ts", mainVideo)
                    }
                }.toByteArray(Charsets.UTF_8)
            }
            manifests[path] = rewrite(hls, 0, true)
        }
        resources = addresses
        videoPaths = video
        playlists = manifests
    }

    companion object {
        private val URI_ATTRIBUTE = Regex("([:,]\\s*)URI=\"([^\"]+)\"")
        private val MEDIA_EXTENSIONS = setOf("ts", "mp4", "m4s", "m4a", "aac", "ac3", "ec3", "vtt", "webvtt", "key", "bin", "jpg", "png")
    }
}
