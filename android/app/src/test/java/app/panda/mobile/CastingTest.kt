package app.panda.mobile

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.URL
import java.nio.file.Files
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors

class CastingTest {
    private val loopback = InetAddress.getByName("127.0.0.1") as Inet4Address
    private val token = "loopback-token-only"
    private val transport = "urn:schemas-upnp-org:service:AVTransport:1"

    @Test
    fun discoversOnlySamePeerDescriptionsAndResolvesRendererControl() {
        val peer = InetAddress.getByName("192.168.0.14") as Inet4Address
        val link = CastLink(InetAddress.getByName("192.168.0.5") as Inet4Address, 24)
        assertTrue(link.contains(peer))
        assertFalse(link.contains(InetAddress.getByName("192.168.1.14") as Inet4Address))
        assertNotNull(Dlna.location("HTTP/1.1 200 OK\r\nLoCaTiOn: http://192.168.0.14:8635/d.xml\r\n", peer))
        assertNull(Dlna.location("HTTP/1.1 200 OK\r\nLocation: http://192.168.0.15/d.xml\r\n", peer))
        assertNull(Dlna.location("HTTP/1.1 200 OK\r\nLocation: http://evil@192.168.0.14/d.xml\r\n", peer))
        assertNull(Dlna.location("NOTIFY * HTTP/1.1\r\nLocation: http://192.168.0.14/d.xml\r\n", peer))
    }

    @Test
    fun castsPreparedHlsAndMp4ThroughAReceiverScopedRelay() {
        val worker = Executors.newCachedThreadPool()
        val receiver = HttpServer.create(InetSocketAddress(loopback, 0), 0).apply { executor = worker }
        val temp = Files.createTempDirectory("panda-cast-test").toFile()
        val proxy = LocalProxyServer({ null }, temp, "1.2.5", sessionKey = token)
        val calls = CopyOnWriteArrayList<String>()
        val upstream = CopyOnWriteArrayList<String>()
        var videoUrl = ""
        var metadata = ""
        var seek = ""
        var state = "PLAYING"
        var rejectNextPlay = false
        receiver.createContext("/renderer.xml") { exchange ->
            exchange.reply("""<root xmlns="urn:schemas-upnp-org:device-1-0"><device><deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType><friendlyName>客厅 &amp; TV</friendlyName><serviceList><service><serviceType>$transport</serviceType><controlURL>/control</controlURL></service></serviceList></device></root>""")
        }
        receiver.createContext("/upstream") { exchange ->
            upstream.add("${exchange.requestURI.path}:${exchange.requestMethod}:${exchange.requestHeaders.getFirst("Referer")}")
            val range = exchange.requestHeaders.getFirst("Range")?.takeUnless { exchange.requestURI.path.endsWith(".m4s") }
            exchange.responseHeaders.set("Content-Type", if (exchange.requestURI.path.endsWith(".mp4")) "video/mp4" else "video/mp2t")
            if (range != null) exchange.responseHeaders.set("Content-Range", "bytes 0-1/4")
            exchange.reply(if (range == null) "data" else "da", if (range == null) 200 else 206)
        }
        receiver.createContext("/control") { exchange ->
            val action = exchange.requestHeaders.getFirst("SOAPAction").substringAfter('#').trim('"')
            calls.add(action)
            val request = exchange.requestBody.bufferedReader().use { it.readText() }
            var result = ""
            when (action) {
                "SetAVTransportURI" -> {
                    videoUrl = request.substringAfter("<CurrentURI>").substringBefore("</CurrentURI>")
                    metadata = request.substringAfter("<CurrentURIMetaData>").substringBefore("</CurrentURIMetaData>")
                }
                "Play" -> {
                    if (rejectNextPlay) {
                        exchange.reply("<Fault/>", 500)
                        return@createContext
                    }
                    state = "PLAYING"
                    val first = request(videoUrl).body
                    if (videoUrl.endsWith(".m3u8")) {
                        val variantPath = first.lineSequence().first { it.startsWith("/play/") }
                        val variant = request(URL(URL(videoUrl), variantPath).toString()).body
                        val segmentPath = variant.lineSequence().first { it.startsWith("/play/") }
                        request(URL(URL(videoUrl), segmentPath).toString())
                    }
                }
                "Seek" -> seek = request.substringAfter("<Target>").substringBefore("</Target>")
                "Pause" -> state = "PAUSED_PLAYBACK"
                "GetTransportInfo" -> result = "<CurrentTransportState>$state</CurrentTransportState>"
                "GetPositionInfo" -> result = "<RelTime>00:01:45.5</RelTime>"
            }
            exchange.reply("<response>$result</response>")
        }
        receiver.start()
        val receiverOrigin = "http://127.0.0.1:${receiver.address.port}"
        val dlna = Dlna()
        try {
            proxy.start()
            val device = dlna.describe(CastLink(loopback, 8), loopback, "$receiverOrigin/renderer.xml".toHttpUrl())!!
            assertEquals("客厅 & TV", device.name)
            proxy.casting = MobileCasting({ listOf(device) }, dlna, proxy::prepareCast)

            fun segment(filename: String): String = "${proxy.origin}/__panda/seg/$token?u=${encode("$receiverOrigin/upstream/$filename")}&r=${encode("https://catalogue.example/")}"
            val playlist = """#EXTM3U
                |#EXT-X-TARGETDURATION:10
                |#EXT-X-KEY:METHOD=AES-128,URI="${segment("key.bin")}"
                |#EXT-X-MAP:URI="${segment("init.mp4")}"
                |#EXTINF:10,
                |${segment("video.m4s")}
                |#EXT-X-ENDLIST
            """.trimMargin()
            fun register(text: String): String {
                val response = request(proxy.origin + "/__panda/playlist", "POST", text, authorized = true)
                val id = JsonParser.parseString(response.body).asJsonObject["id"].asString
                return proxy.origin + "/__panda/playlist/$token/$id.m3u8"
            }
            val variant = register(playlist)
            val music = register("#EXTM3U\n#EXTINF:10,\n${segment("audio.aac")}\n#EXT-X-ENDLIST")
            val source = register(
                """#EXTM3U
                    |#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Stereo",URI="$music"
                    |#EXT-X-STREAM-INF:BANDWIDTH=100000,AUDIO="a"
                    |$variant
                """.trimMargin(),
            )
            assertEquals(401, request(proxy.origin + "/__panda/cast/discover", "POST", "{}").status)
            val found = command(proxy, "discover").getAsJsonArray("devices").single().asJsonObject
            val input = JsonObject().apply {
                addProperty("format", "hls")
                addProperty("url", source)
                addProperty("deviceId", found["id"].asString)
                addProperty("title", "A & B")
                addProperty("position", 95.5)
            }
            val session = command(proxy, "start", input)
            assertTrue(session["resumed"].asBoolean)
            assertEquals("00:01:35", seek)
            assertTrue(metadata.contains("A &amp;amp; B"))
            assertTrue(metadata.contains("application/vnd.apple.mpegurl"))
            val master = request(videoUrl)
            assertFalse(master.body.contains(token))
            assertFalse(master.body.contains("127.0.0.1"))
            val variantPath = master.body.lineSequence().first { it.startsWith("/play/") }
            val audioPath = Regex("URI=\"([^\"]+)\"").find(master.body)!!.groupValues[1]
            val audio = request(URL(URL(videoUrl), audioPath).toString()).body
            val audioSegment = audio.lineSequence().first { it.startsWith("/play/") && it.endsWith(".aac") }
            assertEquals("data", request(URL(URL(videoUrl), audioSegment).toString()).body)
            val hls = request(URL(URL(videoUrl), variantPath).toString())
            assertTrue(hls.body.contains(".m4s"))
            val segmentPath = hls.body.lineSequence().first { it.startsWith("/play/") && it.endsWith(".m4s") }
            val slice = request(URL(URL(videoUrl), segmentPath).toString(), range = "bytes=1-2")
            assertEquals(206, slice.status)
            assertEquals("bytes 1-2/4", slice.contentRange)
            assertEquals("at", slice.body)
            assertTrue(hls.body.contains(".mp4\""))
            assertTrue(hls.body.contains(".bin\""))
            assertFalse(hls.body.contains(token))
            assertFalse(hls.body.contains("127.0.0.1"))
            assertEquals(master.body.toByteArray().size, request(videoUrl, "HEAD").length)
            assertEquals(404, request(URL(URL(videoUrl), "/__panda/config.json").toString()).status)
            assertEquals(404, request("$videoUrl?u=another-target").status)
            assertTrue(upstream.contains("/upstream/video.m4s:GET:https://catalogue.example/"))
            assertTrue(upstream.contains("/upstream/audio.aac:GET:https://catalogue.example/"))
            val cast = JsonObject().apply { addProperty("id", session["id"].asString) }
            assertTrue(command(proxy, "pause", cast)["paused"].asBoolean)
            assertEquals(105.5, command(proxy, "status", cast)["position"].asDouble, 0.001)
            assertFalse(command(proxy, "play", cast)["paused"].asBoolean)
            assertTrue(command(proxy, "stop", cast)["stopped"].asBoolean)
            assertTrue(runCatching { request(videoUrl) }.isFailure)

            input.addProperty("format", "mp4")
            input.addProperty("url", segment("video.mp4"))
            rejectNextPlay = true
            assertEquals(502, request(proxy.origin + "/__panda/cast/start", "POST", input.toString(), authorized = true).status)
            assertTrue(runCatching { request(videoUrl) }.isFailure)
            rejectNextPlay = false
            val mp4 = command(proxy, "start", input)
            val range = request(videoUrl, range = "bytes=0-1")
            assertEquals(206, range.status)
            assertEquals("bytes 0-1/4", range.contentRange)
            assertEquals("da", range.body)
            assertEquals(4, request(videoUrl, "HEAD").length)
            cast.addProperty("id", mp4["id"].asString)
            command(proxy, "stop", cast)
            assertEquals(listOf("SetAVTransportURI", "Play", "Seek"), calls.take(3))
        } finally {
            proxy.stop()
            receiver.stop(0)
            worker.shutdownNow()
            temp.deleteRecursively()
        }
    }

    private fun command(proxy: LocalProxyServer, action: String, payload: JsonObject = JsonObject()): JsonObject {
        val response = request("${proxy.origin}/__panda/cast/$action", "POST", payload.toString(), authorized = true)
        assertEquals(200, response.status)
        return JsonParser.parseString(response.body).asJsonObject
    }

    private data class Response(val status: Int, val body: String, val length: Int, val contentRange: String?)

    private fun request(url: String, method: String = "GET", payload: String? = null, authorized: Boolean = false, range: String? = null): Response {
        val connection = URL(url).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = method
            connection.connectTimeout = 2000
            connection.readTimeout = 15000
            if (authorized) connection.setRequestProperty("X-Panda-Token", token)
            if (range != null) connection.setRequestProperty("Range", range)
            if (payload != null) {
                connection.doOutput = true
                connection.outputStream.use { it.write(payload.toByteArray()) }
            }
            val code = connection.responseCode
            val body = if (code < 400 && method != "HEAD") connection.inputStream.bufferedReader().use { it.readText() } else ""
            return Response(code, body, connection.contentLength, connection.getHeaderField("Content-Range"))
        } finally {
            connection.disconnect()
        }
    }

    private fun HttpExchange.reply(text: String, code: Int = 200) = use {
        val bytes = text.toByteArray()
        if (requestMethod == "HEAD") {
            responseHeaders.set("Content-Length", bytes.size.toString())
            sendResponseHeaders(code, -1)
        } else {
            sendResponseHeaders(code, bytes.size.toLong())
            responseBody.use { it.write(bytes) }
        }
    }

    private fun encode(value: String): String = Base64.getUrlEncoder().withoutPadding().encodeToString(value.toByteArray())
}
