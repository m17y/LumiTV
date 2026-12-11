package app.lumi.mobile

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.nio.charset.StandardCharsets
import java.util.Base64

class LocalProxyServerTest {
    private lateinit var tempDir: File
    private lateinit var server: LocalProxyServer
    private val testKey = "lumi-android-test-key-012345"

    @Before
    fun setUp() {
        tempDir = File(System.getProperty("java.io.tmpdir"), "lumi-android-test-${System.nanoTime()}").apply {
            mkdirs()
        }
        val staticFiles = mapOf(
            "index.html" to "<!doctype html><title>Lumi</title>".toByteArray(StandardCharsets.UTF_8),
            "resources/play-sources.json" to "{\"sources\":[]}".toByteArray(StandardCharsets.UTF_8),
        )
        server = LocalProxyServer(
            staticAssetProvider = { path -> staticFiles[path] },
            storageRoot = File(tempDir, "storage"),
            appVersion = "1.2.1",
            arch = "arm64-v8a",
            sessionKey = testKey,
        )
        server.start()
    }

    @After
    fun tearDown() {
        server.stop()
        tempDir.deleteRecursively()
    }

    @Test
    fun servesConfigAndStaticFilesAndBlocksTraversal() {
        val (cfgCode, cfgBody) = request("GET", "/__lumi/config.json")
        assertEquals(200, cfgCode)
        assertTrue(cfgBody.contains("\"platform\":\"android\""))
        assertTrue(cfgBody.contains("\"version\":\"1.2.1\""))

        val (idxCode, idxBody) = request("GET", "/")
        assertEquals(200, idxCode)
        assertTrue(idxBody.contains("<title>Lumi</title>"))

        val (badCode, _) = request("GET", "/../secret.txt")
        assertEquals(403, badCode)
    }

    @Test
    fun rejectsMissingAuthorizationHeader() {
        val (code, _) = request("GET", "/__lumi/storage/user-state")
        assertEquals(401, code)
    }

    @Test
    fun publicRoutesRejectLocalNetworkDestinations() {
        val local = server.origin + "/index.html"
        val fetch = URL(server.origin + "/__lumi/fetch").openConnection() as HttpURLConnection
        try {
            fetch.requestMethod = "POST"
            fetch.doOutput = true
            fetch.setRequestProperty("X-Lumi-Token", testKey)
            fetch.outputStream.use { it.write("""{"url":"$local","publicOnly":true}""".toByteArray()) }
            assertEquals(200, fetch.responseCode)
            assertEquals("0", fetch.getHeaderField("X-Upstream-Status"))
        } finally {
            fetch.disconnect()
        }

        val encoded = Base64.getUrlEncoder().withoutPadding().encodeToString(local.toByteArray())
        assertEquals(502, request("GET", "/__lumi/seg/$testKey?u=$encoded&public=1").first)
    }

    @Test
    fun publicRoutesAllowResolvedFakeIpWhileBlockingLiteralAndPrivateAddresses() {
        assertFalse(LocalProxyServer.isPublicRouteUrl("http://198.18.0.1/api".toHttpUrl()))
        assertFalse(LocalProxyServer.isPublicRouteUrl("http://127.0.0.1/api".toHttpUrl()))
        assertFalse(LocalProxyServer.isPublicRouteUrl("http://192.168.1.1/api".toHttpUrl()))
        assertTrue(LocalProxyServer.isPublicRouteUrl("https://cj.lzcaiji.com/api.php/provide/vod/".toHttpUrl()))

        assertFalse(LocalProxyServer.isIpLiteral("cj.lzcaiji.com"))
        assertTrue(LocalProxyServer.isIpLiteral("198.18.0.1"))
        assertTrue(LocalProxyServer.isIpLiteral("[2001:db8::1]"))

        val fakeIp = InetAddress.getByName("198.18.0.42")
        assertFalse(LocalProxyServer.isPublicAddress(fakeIp, allowFakeIp = false))
        assertTrue(LocalProxyServer.isPublicAddress(fakeIp, allowFakeIp = true))
        assertTrue(LocalProxyServer.isPublicAddress(InetAddress.getByName("198.19.255.254"), allowFakeIp = true))

        for (blocked in listOf("127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.1.1", "100.64.0.1", "::1", "fc00::1", "fe80::1", "64:ff9b::127.0.0.1", "64:ff9b::192.168.1.1")) {
            assertFalse("expected $blocked to stay blocked", LocalProxyServer.isPublicAddress(InetAddress.getByName(blocked), allowFakeIp = true))
        }
        assertTrue(LocalProxyServer.isPublicAddress(InetAddress.getByName("223.5.5.5"), allowFakeIp = false))
        assertTrue(LocalProxyServer.isPublicAddress(InetAddress.getByName("64:ff9b::223.5.5.5"), allowFakeIp = false))

        // Public POST requests (e.g. TVBox JS spiders) are allowed past method validation, while PUT/DELETE stay rejected.
        val local = server.origin + "/index.html"
        val postLocal = URL(server.origin + "/__lumi/fetch").openConnection() as HttpURLConnection
        try {
            postLocal.requestMethod = "POST"
            postLocal.doOutput = true
            postLocal.setRequestProperty("X-Lumi-Token", testKey)
            postLocal.outputStream.use { it.write("""{"url":"$local","method":"POST","body":"a=1","publicOnly":true}""".toByteArray()) }
            assertEquals(200, postLocal.responseCode)
            assertEquals("0", postLocal.getHeaderField("X-Upstream-Status"))
        } finally {
            postLocal.disconnect()
        }

        val deletePublic = URL(server.origin + "/__lumi/fetch").openConnection() as HttpURLConnection
        try {
            deletePublic.requestMethod = "POST"
            deletePublic.doOutput = true
            deletePublic.setRequestProperty("X-Lumi-Token", testKey)
            deletePublic.outputStream.use { it.write("""{"url":"https://cj.lzcaiji.com/","method":"DELETE","publicOnly":true}""".toByteArray()) }
            assertEquals(400, deletePublic.responseCode)
        } finally {
            deletePublic.disconnect()
        }
    }

    @Test
    fun mediaRelayPreservesPluginCredentialsAndFiltersApplicationHeaders() {
        val upstream = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
        var captured = ""
        val worker = Thread {
            upstream.accept().use { socket ->
                val reader = socket.getInputStream().bufferedReader(StandardCharsets.US_ASCII)
                val lines = mutableListOf<String>()
                while (true) {
                    val line = reader.readLine() ?: break
                    if (line.isEmpty()) break
                    lines += line
                }
                captured = lines.joinToString("\n").lowercase()
                socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nContent-Length: 3\r\nConnection: close\r\n\r\nts!".toByteArray())
            }
        }.apply { isDaemon = true; start() }
        fun encoded(text: String) = Base64.getUrlEncoder().withoutPadding().encodeToString(text.toByteArray())
        val url = encoded("http://127.0.0.1:${upstream.localPort}/segment.ts")
        val headers = encoded("""{"Cookie":"session=1","Authorization":"Bearer source-token","Origin":"https://source.example.org","X-Video-Token":"video-token","X-Lumi-Token":"private","Connection":"private"}""")
        try {
            assertEquals(200 to "ts!", request("GET", "/__lumi/seg/$testKey?u=$url&h=$headers"))
            worker.join(1000)
            assertTrue(captured.contains("cookie: session=1"))
            assertTrue(captured.contains("authorization: bearer source-token"))
            assertTrue(captured.contains("origin: https://source.example.org"))
            assertTrue(captured.contains("x-video-token: video-token"))
            assertTrue(!captured.contains("x-lumi-token") && !captured.contains("connection: private"))
        } finally { upstream.close() }
    }

    @Test
    fun persistsStorageAtomicallyAndRejectsInvalidKeys() {
        val path = "/__lumi/storage/user-state"
        assertEquals(404, request("GET", path, testKey).first)
        val payload = "{\"favorites\":[\"db-1292052\"]}"
        val (putCode, _) = request("PUT", path, testKey, payload)
        assertEquals(204, putCode)

        val (getCode, getBody) = request("GET", path, testKey)
        assertEquals(200, getCode)
        assertEquals(payload, getBody)

        val replacement = "{\"favorites\":[]}"
        assertEquals(204, request("PUT", path, testKey, replacement).first)
        assertEquals(200 to replacement, request("GET", path, testKey))

        val (badCode, _) = request("GET", "/__lumi/storage/..%2Fescape", testKey)
        assertEquals(400, badCode)
    }

    @Test
    fun reportsStorageFailuresAndCleansTemporaryFile() {
        val path = "/__lumi/storage/user-state"
        val target = File(tempDir, "storage/user-state.json").apply { mkdirs() }
        val marker = File(target, "marker").apply { writeText("preserved") }
        assertEquals(500, request("GET", path, testKey).first)
        assertEquals(500, request("PUT", path, testKey, "{}").first)
        assertEquals("preserved", marker.readText())
        assertEquals(listOf(target.name), target.parentFile!!.list()!!.toList())
    }

    @Test
    fun registersAndServesHlsPlaylistsWithCors() {
        val m3u8 = "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4.0,\nhttp://127.0.0.1/seg.ts\n#EXT-X-ENDLIST\n"
        val (postCode, postBody) = request("POST", "/__lumi/playlist", testKey, m3u8)
        assertEquals(200, postCode)
        val id = Regex("\"id\":\"([^\"]+)\"").find(postBody)?.groupValues?.get(1)
        assertNotNull(id)

        val conn = URL("${server.origin}/__lumi/playlist/$testKey/$id.m3u8").openConnection() as HttpURLConnection
        conn.requestMethod = "GET"
        assertEquals(200, conn.responseCode)
        assertEquals("*", conn.getHeaderField("Access-Control-Allow-Origin"))
        val served = conn.inputStream.bufferedReader(StandardCharsets.UTF_8).readText()
        assertEquals(m3u8, served)
        conn.disconnect()
    }

    @Test
    fun decodesBase64UrlAndBrotliPayload() {
        val decoded = LocalProxyServer.decodeBase64Url("aHR0cHM6Ly9tb3ZpZS5kb3ViYW4uY29tLw")
        assertEquals("https://movie.douban.com/", decoded)

        // Valid Brotli-compressed UTF-8 "Hello Lumi!"
        val sampleBr = byteArrayOf(0x0b, 0x05, 0x80.toByte(), 0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x4c, 0x75, 0x6d, 0x69, 0x21, 0x03)
        val out = LocalProxyServer.decompressBrotli(sampleBr)
        assertNotNull(out)
        assertEquals("Hello Lumi!", String(out!!, StandardCharsets.UTF_8))
    }

    /** A player that seeks or switches sources closes its socket mid-response. Writing must never escape as an exception. */
    @Test
    fun responseWritersTolerateDisconnectedPlayer() {
        val broken = object : OutputStream() {
            override fun write(b: Int) {
                throw IOException("Broken pipe")
            }

            override fun write(b: ByteArray, off: Int, len: Int) {
                throw IOException("Broken pipe")
            }
        }
        val writeResponse = LocalProxyServer::class.java.getDeclaredMethod(
            "writeResponse",
            OutputStream::class.java,
            Int::class.javaPrimitiveType,
            Map::class.java,
            ByteArray::class.java,
        )
        writeResponse.isAccessible = true
        writeResponse.invoke(server, broken, 200, mapOf("Content-Type" to "text/plain"), "ok".toByteArray())

        val writeStreaming = LocalProxyServer::class.java.getDeclaredMethod(
            "writeStreamingResponse",
            OutputStream::class.java,
            Int::class.javaPrimitiveType,
            Map::class.java,
            Long::class.javaPrimitiveType,
            java.io.InputStream::class.java,
            Long::class.javaPrimitiveType,
        )
        writeStreaming.isAccessible = true
        writeStreaming.invoke(
            server,
            broken,
            200,
            mapOf("Content-Type" to "video/mp2t"),
            1024L,
            ByteArrayInputStream(ByteArray(1024)),
            0L,
        )
    }

    /** Aborting an in-flight segment request must leave the proxy able to answer the next request. */
    @Test
    fun survivesClientAbortDuringSegmentStreaming() {
        val upstream = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
        val upstreamThread = Thread {
            try {
                upstream.accept().use { peer ->
                    val input = peer.getInputStream()
                    val buffer = ByteArray(4096)
                    input.read(buffer)
                    val head = "HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nContent-Length: 8388608\r\n\r\n"
                    val out = peer.getOutputStream()
                    out.write(head.toByteArray(StandardCharsets.US_ASCII))
                    repeat(64) {
                        out.write(ByteArray(64 * 1024))
                        out.flush()
                        Thread.sleep(15)
                    }
                }
            } catch (_: Exception) {
                // The proxy or test client aborted the transfer.
            }
        }.apply {
            isDaemon = true
            start()
        }

        val upstreamUrl = "http://127.0.0.1:${upstream.localPort}/segment.ts"
        val encoded = Base64.getUrlEncoder().withoutPadding().encodeToString(upstreamUrl.toByteArray(StandardCharsets.UTF_8))
        val client = Socket(InetAddress.getLoopbackAddress(), server.port)
        client.use { socket ->
            val request = "GET /__lumi/seg/$testKey?u=$encoded HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n\r\n"
            socket.getOutputStream().write(request.toByteArray(StandardCharsets.US_ASCII))
            socket.getOutputStream().flush()
            val buffer = ByteArray(256)
            socket.getInputStream().read(buffer)
        }
        // Force an RST so the proxy's next socket write fails, as it does when a player seeks.
        client.close()
        Thread.sleep(120)

        val (code, body) = request("GET", "/__lumi/config.json")
        assertEquals(200, code)
        assertTrue(body.contains("\"platform\":\"android\""))
        upstream.close()
        upstreamThread.interrupt()
    }

    @Test
    fun proxySettingsRoundTripAndValidation() {
        val (getCode, initial) = request("GET", "/__lumi/proxy", testKey)
        assertEquals(200, getCode)
        assertTrue(initial.contains("\"enabled\":false"))

        val config = """{"enabled":true,"type":"socks","host":"127.0.0.1","port":7890}"""
        val (setCode, _) = request("POST", "/__lumi/proxy", testKey, config)
        assertEquals(200, setCode)

        val (_, saved) = request("GET", "/__lumi/proxy", testKey)
        assertTrue(saved.contains("\"enabled\":true"))
        assertTrue(saved.contains("\"host\":\"127.0.0.1\""))
        assertTrue(saved.contains("\"port\":7890"))
        assertTrue(File(File(tempDir, "storage"), "network-proxy.json").exists())

        val (badCode, _) = request("POST", "/__lumi/proxy", testKey, """{"enabled":true,"type":"ftp","host":"a","port":1}""")
        assertEquals(400, badCode)

        val (offCode, _) = request("POST", "/__lumi/proxy", testKey, """{"enabled":false}""")
        assertEquals(200, offCode)
        val (_, cleared) = request("GET", "/__lumi/proxy", testKey)
        assertTrue(cleared.contains("\"enabled\":false"))
        assertFalse(File(File(tempDir, "storage"), "network-proxy.json").exists())
    }

    private fun request(method: String, path: String, token: String? = null, body: String? = null): Pair<Int, String> {
        val conn = URL("${server.origin}$path").openConnection() as HttpURLConnection
        conn.requestMethod = method
        if (token != null) conn.setRequestProperty("X-Lumi-Token", token)
        if (body != null) {
            conn.doOutput = true
            conn.outputStream.use { it.write(body.toByteArray(StandardCharsets.UTF_8)) }
        }
        val code = conn.responseCode
        val stream = if (code >= 400) conn.errorStream else conn.inputStream
        val text = stream?.bufferedReader(StandardCharsets.UTF_8)?.readText() ?: ""
        conn.disconnect()
        return code to text
    }
}
