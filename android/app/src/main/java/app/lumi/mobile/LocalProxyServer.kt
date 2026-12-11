package app.lumi.mobile

import app.lumi.tv.net.DiagLog
import app.lumi.tv.net.PublicDns
import com.google.gson.Gson
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Authenticator
import okhttp3.Credentials
import okhttp3.OkHttpClient
import okhttp3.Route
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.brotli.dec.BrotliInputStream
import android.annotation.SuppressLint
import android.os.Build
import android.os.SystemClock
import java.io.BufferedInputStream
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.FileNotFoundException
import java.io.IOException
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.SecureRandom
import java.util.LinkedHashMap
import java.util.Locale
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

data class NativeAction(val name: String, val payload: JsonObject)

/**
 * An outbound proxy configured by the user, usually a proxy app running on the same phone.
 *
 * Cellular carriers here blackhole a lot of overseas address ranges. Wi-Fi works because it takes
 * a different route; the fix is to send those requests through a proxy the user can reach. Both
 * clients below are rebuilt whenever this changes, so no restart or reinstall is needed.
 */
data class NetworkProxy(
    val type: String,
    val host: String,
    val port: Int,
    val username: String = "",
    val password: String = "",
) {
    val enabled: Boolean get() = type == "http" || type == "socks"
}

class LocalProxyServer(
    private val staticAssetProvider: (String) -> ByteArray?,
    private val storageRoot: File,
    private val appVersion: String,
    private val arch: String = "arm64",
    val sessionKey: String = generateSecret(),
    private val onNativeAction: ((NativeAction) -> Unit)? = null,
    private val updater: MobileUpdater? = null,
    private val onInstallApk: ((File) -> String)? = null,
    private val context: android.content.Context? = null,
) {
    private val tvBox by lazy { context?.let { app.lumi.tv.tvbox.TvBoxNativeHost(it, { port }) } }
    internal var casting: MobileCasting? = null
    private val gson = Gson()
    private val running = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    private var acceptThread: Thread? = null
    private val workers: ExecutorService = Executors.newCachedThreadPool { runnable ->
        Thread(runnable, "lumi-local-proxy-worker").apply {
            isDaemon = true
            // Media seeks and source switches abort in-flight loopback requests. A failed socket
            // write must never reach Android's default uncaught handler, which kills the process.
            setUncaughtExceptionHandler { _, _ -> }
        }
    }

    private val playlistLock = Any()
    private val playlists = object : LinkedHashMap<String, String>(32, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?): Boolean = size > 32
    }

    private fun buildClient(proxy: NetworkProxy?, publicOnly: Boolean): OkHttpClient = OkHttpClient.Builder()
        // Short enough that a blackholed address cannot eat the whole per-request budget: catalogue
        // pages give up at 6.5s, so a 10s connect timeout meant only the first address ever got a
        // real chance and a dead one sank the source.
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .followRedirects(!publicOnly)
        .followSslRedirects(!publicOnly)
        .apply {
            if (proxy?.enabled == true) {
                val kind = if (proxy.type == "socks") Proxy.Type.SOCKS else Proxy.Type.HTTP
                proxy(Proxy(kind, InetSocketAddress.createUnresolved(proxy.host, proxy.port)))
                // A proxy is often password protected. Credentials go to the proxy only, never to
                // the origin, and OkHttp caches the successful scheme for subsequent requests.
                if (proxy.username.isNotEmpty()) {
                    proxyAuthenticator(object : Authenticator {
                        override fun authenticate(route: Route?, response: okhttp3.Response): okhttp3.Request? {
                            val credential = Credentials.basic(proxy.username, proxy.password)
                            if (credential == response.request.header("Proxy-Authorization")) return null
                            return response.request.newBuilder()
                                .header("Proxy-Authorization", credential)
                                .build()
                        }
                    })
                }
            }
        }
        .build()

    @Volatile
    private var httpClient: OkHttpClient
    @Volatile
    private var publicClient: OkHttpClient

    @Volatile
    private var proxyConfig: NetworkProxy? = null

    private val proxyFile: File get() = File(storageRoot, "network-proxy.json")

    init {
        PublicDns.tag = TAG
        // Load before the first request: the WebView can issue a fetch as soon as start() returns.
        proxyConfig = loadProxy()
        httpClient = buildClient(proxyConfig, publicOnly = false)
        publicClient = buildClient(proxyConfig, publicOnly = true)
        // PublicDns keeps the system answer when it is usable and asks DNS over HTTPS when it is
        // not. The desktop build has always done this; without it a phone whose local resolver is
        // hijacked or timing out reported "未找到可用片源" for a source that played on a Mac.
        // It is deliberately not attached when a proxy is set: the proxy resolves the hostname,
        // and a local resolver that cannot reach the carrier blackhole is not in the path anymore.
        if (proxyConfig?.enabled != true) {
            publicClient = publicClient.newBuilder().dns(PublicDns).build()
        }
    }

    @Volatile
    var port: Int = 0
        private set

    val origin: String
        get() = "http://127.0.0.1:$port"

    /**
     * Drops pooled connections and cached resolvable answers after the phone changes network.
     *
     * A socket that was healthy on Wi-Fi is a black hole on cellular, but OkHttp keeps handing it
     * out until a request fails on it — and each failure costs a full connect timeout, which is
     * exactly the budget a source sweep does not have. Switching away also invalidates whatever the
     * previous link's resolver taught us.
     */
    fun onNetworkChanged(transport: String) {
        httpClient.connectionPool.evictAll()
        PublicDns.clearCache()
        DiagLog.i("[net] transport -> $transport; pooled connections dropped")
    }

    fun start(): Int {
        if (running.get() && port > 0) return port
        storageRoot.mkdirs()
        val socket = ServerSocket(0, 64, InetAddress.getByName("127.0.0.1"))
        serverSocket = socket
        port = socket.localPort
        running.set(true)
        DiagLog.i("[boot] local proxy :$port app=$appVersion arch=$arch ipv4First=true proxy=${proxyConfig?.let { "${it.type}://${it.host}:${it.port}" } ?: "direct"}")
        acceptThread = Thread({
            while (running.get()) {
                try {
                    val client = socket.accept()
                    workers.execute {
                        try {
                            handleClient(client)
                        } catch (_: Throwable) {
                            // Client aborts (seek/source switch), timeouts and malformed requests are
                            // routine for a media proxy and must stay silent.
                        } finally {
                            try {
                                client.close()
                            } catch (_: Exception) {
                                // The peer already closed the socket.
                            }
                        }
                    }
                } catch (_: IOException) {
                    if (!running.get()) break
                } catch (_: Throwable) {
                    if (!running.get()) break
                }
            }
        }, "lumi-local-proxy").apply {
            isDaemon = true
            start()
        }
        return port
    }

    fun stop() {
        casting?.close()
        tvBox?.close()
        running.set(false)
        try {
            serverSocket?.close()
        } catch (_: IOException) {
            // ignore
        }
        serverSocket = null
        port = 0
        updater?.shutdown()
        workers.shutdownNow()
    }

    private data class HttpReq(
        val method: String,
        val path: String,
        val query: Map<String, String>,
        val headers: Map<String, String>,
        val body: ByteArray,
    )

    private fun handleClient(socket: Socket) {
        socket.use { sock ->
            sock.soTimeout = 15_000
            val input = BufferedInputStream(sock.getInputStream())
            val output = sock.getOutputStream()
            val req = readHttpRequest(input) ?: run {
                writeResponse(output, 400, mapOf("Content-Type" to "text/plain"), "Bad Request".toByteArray())
                return
            }

            if (req.method == "OPTIONS") {
                writeResponse(output, 204, corsHeaders(), ByteArray(0))
                return
            }

            when {
                req.path == "/__lumi/config.json" && req.method == "GET" -> handleConfig(output)
                req.path == "/__lumi/proxy" && req.method == "GET" -> {
                    if (!isAuthorizedHeader(req)) {
                        writeResponse(output, 401, mapOf("Content-Type" to "text/plain"), "Unauthorized".toByteArray())
                        return
                    }
                    handleProxyGet(output)
                }
                req.path == "/__lumi/proxy" && req.method == "POST" -> {
                    if (!isAuthorizedHeader(req)) {
                        writeResponse(output, 401, mapOf("Content-Type" to "text/plain"), "Unauthorized".toByteArray())
                        return
                    }
                    handleProxySet(req, output)
                }
                req.path.startsWith("/__lumi/spider/media/") && req.method == "GET" -> {
                    try {
                        val host = tvBox ?: error("TVBox 原生服务不可用")
                        val media = host.openMedia(req.path.removePrefix("/__lumi/spider/media/"), req.headers["range"])
                        val headers = corsHeaders() + media.headers.filterKeys { !it.equals("Transfer-Encoding", true) && !it.equals("Content-Length", true) } +
                            ("Content-Type" to media.mime)
                        media.body.use { writeResponseHeaders(output, media.status, headers, -1); it.copyTo(output, 32 * 1024); output.flush() }
                    } catch (_: Exception) { writeResponse(output, 502, corsHeaders(), ByteArray(0)) }
                }
                req.path.startsWith("/__lumi/spider/") && req.method == "POST" -> {
                    if (!isAuthorizedHeader(req)) { writeResponse(output, 401, corsHeaders(), ByteArray(0)); return }
                    try {
                        val host = tvBox ?: error("TVBox 原生服务不可用")
                        val value = host.request(req.path.removePrefix("/__lumi/spider/"), app.lumi.tv.model.Json.parseObject(String(req.body, StandardCharsets.UTF_8)))
                        writeJson(output, 200, gson.toJsonTree(value).asJsonObject)
                    } catch (error: Exception) {
                        writeJson(output, 502, JsonObject().apply { addProperty("error", error.message ?: "TVBox 爬虫运行失败") })
                    }
                }
                req.path == "/proxy" && req.method == "GET" -> {
                    try {
                        val result = tvBox?.proxy(req.query) ?: error("TVBox 代理未就绪")
                        val body = when (val value = result.getOrNull(2)) {
                            is java.io.InputStream -> value
                            is ByteArray -> java.io.ByteArrayInputStream(value)
                            else -> java.io.ByteArrayInputStream(value?.toString().orEmpty().toByteArray(StandardCharsets.UTF_8))
                        }
                        body.use { writeResponseHeaders(output, (result.getOrNull(0) as? Number)?.toInt() ?: 200,
                            corsHeaders() + ("Content-Type" to (result.getOrNull(1)?.toString() ?: "application/octet-stream")), -1); it.copyTo(output) }
                    } catch (_: Exception) { writeResponse(output, 502, corsHeaders(), ByteArray(0)) }
                }
                req.path == "/__lumi/fetch" && req.method == "POST" -> {
                    if (!isAuthorizedHeader(req)) {
                        writeResponse(output, 401, mapOf("Content-Type" to "text/plain"), "Unauthorized".toByteArray())
                        return
                    }
                    handleProxyFetch(req, output)
                }
                req.path.startsWith("/__lumi/img/") && req.method == "GET" -> {
                    val tokenPart = req.path.removePrefix("/__lumi/img/")
                    if (tokenPart != sessionKey) {
                        writeResponse(output, 401, mapOf("Content-Type" to "text/plain"), "Unauthorized".toByteArray())
                        return
                    }
                    handleImageProxy(req, output)
                }
                req.path == "/__lumi/playlist" && req.method == "POST" -> {
                    if (!isAuthorizedHeader(req)) {
                        writeResponse(output, 401, mapOf("Content-Type" to "text/plain"), "Unauthorized".toByteArray())
                        return
                    }
                    handleRegisterPlaylist(req, output)
                }
                req.path.startsWith("/__lumi/playlist/") && req.method == "GET" -> handleGetPlaylist(req, output)
                req.path.startsWith("/__lumi/seg/") && req.method == "GET" -> {
                    val tokenPart = req.path.removePrefix("/__lumi/seg/")
                    if (tokenPart != sessionKey) {
                        writeResponse(output, 401, mapOf("Content-Type" to "text/plain"), "Unauthorized".toByteArray())
                        return
                    }
                    handleSegmentProxy(req, output)
                }
                req.path.startsWith("/__lumi/storage/") -> {
                    if (!isAuthorizedHeader(req)) {
                        writeResponse(output, 401, mapOf("Content-Type" to "text/plain"), "Unauthorized".toByteArray())
                        return
                    }
                    handleStorage(req, output)
                }
                req.path.startsWith("/__lumi/native/") && req.method == "POST" -> {
                    if (!isAuthorizedHeader(req)) {
                        writeResponse(output, 401, mapOf("Content-Type" to "text/plain"), "Unauthorized".toByteArray())
                        return
                    }
                    handleNativeAction(req, output)
                }
                req.path.startsWith("/__lumi/cast/") && req.method == "POST" -> {
                    if (!isAuthorizedHeader(req)) {
                        writeResponse(output, 401, emptyMap(), ByteArray(0))
                        return
                    }
                    handleCasting(req, output)
                }
                req.path == "/__lumi/update/download" && req.method == "POST" -> {
                    if (!isAuthorizedHeader(req)) {
                        writeResponse(output, 401, mapOf("Content-Type" to "text/plain"), "Unauthorized".toByteArray())
                        return
                    }
                    handleUpdateDownload(req, output)
                }
                req.path == "/__lumi/update/status" && req.method == "GET" -> {
                    if (!isAuthorizedHeader(req)) {
                        writeResponse(output, 401, mapOf("Content-Type" to "text/plain"), "Unauthorized".toByteArray())
                        return
                    }
                    handleUpdateStatus(output)
                }
                req.path == "/__lumi/update/install" && req.method == "POST" -> {
                    if (!isAuthorizedHeader(req)) {
                        writeResponse(output, 401, mapOf("Content-Type" to "text/plain"), "Unauthorized".toByteArray())
                        return
                    }
                    handleUpdateInstall(output)
                }
                req.method == "GET" || req.method == "HEAD" -> handleStatic(req, output)
                else -> writeResponse(output, 404, mapOf("Content-Type" to "text/plain"), "Not Found".toByteArray())
            }
        }
    }

    private fun readHttpRequest(input: BufferedInputStream, mediaOnly: Boolean = false): HttpReq? {
        val headerBuf = ByteArrayOutputStream()
        var matched = 0
        while (headerBuf.size() < 65_536) {
            val b = input.read()
            if (b == -1) return null
            headerBuf.write(b)
            matched = when {
                matched == 0 && b == '\r'.code -> 1
                matched == 1 && b == '\n'.code -> 2
                matched == 2 && b == '\r'.code -> 3
                matched == 3 && b == '\n'.code -> 4
                b == '\r'.code -> 1
                else -> 0
            }
            if (matched == 4) break
        }
        if (matched != 4) return null

        val headerStr = String(headerBuf.toByteArray(), StandardCharsets.UTF_8)
        val lines = headerStr.split("\r\n")
        val firstLine = lines.firstOrNull()?.split(" ") ?: return null
        if (firstLine.size < 2) return null

        val method = firstLine[0].uppercase(Locale.US)
        val target = firstLine[1]
        val headers = HashMap<String, String>()
        for (i in 1 until lines.size) {
            val line = lines[i]
            if (line.isEmpty()) break
            val colon = line.indexOf(':')
            if (colon <= 0) continue
            headers[line.substring(0, colon).trim().lowercase(Locale.US)] = line.substring(colon + 1).trim()
        }

        val contentLength = headers["content-length"]?.toIntOrNull()?.coerceIn(0, 8 * 1024 * 1024) ?: 0
        if (mediaOnly && (contentLength != 0 || (method != "GET" && method != "HEAD"))) return null
        val body = ByteArray(contentLength)
        var readTotal = 0
        while (readTotal < contentLength) {
            val n = input.read(body, readTotal, contentLength - readTotal)
            if (n <= 0) break
            readTotal += n
        }

        val qIdx = target.indexOf('?')
        val path = if (qIdx >= 0) target.substring(0, qIdx) else target
        val query = HashMap<String, String>()
        if (qIdx >= 0 && qIdx + 1 < target.length) {
            for (pair in target.substring(qIdx + 1).split('&')) {
                if (pair.isEmpty()) continue
                val eq = pair.indexOf('=')
                if (eq >= 0) {
                    val k = urlDecode(pair.substring(0, eq))
                    val v = urlDecode(pair.substring(eq + 1))
                    query[k] = v
                } else {
                    query[urlDecode(pair)] = ""
                }
            }
        }

        return HttpReq(method, path, query, headers, if (readTotal == contentLength) body else body.copyOf(readTotal))
    }

    /**
     * Applies a new outbound proxy without restarting the local server.
     *
     * Old pooled sockets belong to the previous route and would keep using it even after the
     * setting changes, so both pools are evicted along with the resolver cache.
     */
    private fun applyProxy(next: NetworkProxy?) {
        val previous = proxyConfig
        proxyConfig = next
        val base = buildClient(next, publicOnly = false)
        httpClient = base
        val public = buildClient(next, publicOnly = true)
        publicClient = if (next?.enabled == true) public else public.newBuilder().dns(PublicDns).build()
        httpClient.connectionPool.evictAll()
        publicClient.connectionPool.evictAll()
        PublicDns.clearCache()
        try {
            if (next == null || !next.enabled) {
                if (proxyFile.exists()) proxyFile.delete()
            } else {
                val obj = JsonObject().apply {
                    addProperty("type", next.type)
                    addProperty("host", next.host)
                    addProperty("port", next.port)
                    addProperty("username", next.username)
                    addProperty("password", next.password)
                }
                proxyFile.writeText(gson.toJson(obj), StandardCharsets.UTF_8)
            }
        } catch (error: IOException) {
            DiagLog.w("[proxy] save failed: ${error.javaClass.simpleName}: ${error.message}")
        }
        val before = if (previous?.enabled == true) "${previous.type} ${previous.host}:${previous.port}" else "direct"
        val after = if (next?.enabled == true) "${next.type} ${next.host}:${next.port}" else "direct"
        DiagLog.i("[proxy] $before -> $after; connections reset")
    }

    private fun loadProxy(): NetworkProxy? {
        val file = proxyFile
        if (!file.exists()) return null
        val parsed = try {
            JsonParser.parseString(file.readText(Charsets.UTF_8)).asJsonObject
        } catch (_: Exception) {
            return null
        }
        val rawType = parsed.get("type")?.asString?.lowercase(Locale.US).orEmpty()
        val rawHost = parsed.get("host")?.asString?.trim().orEmpty()
        val rawPort = runCatching { parsed.get("port")?.asInt ?: 0 }.getOrNull() ?: 0
        if (rawType != "http" && rawType != "socks") return null
        if (rawHost.isEmpty() || rawPort !in 1..65535) return null
        return NetworkProxy(
            type = rawType,
            host = rawHost,
            port = rawPort,
            username = parsed.get("username")?.asString.orEmpty(),
            password = parsed.get("password")?.asString.orEmpty(),
        )
    }

    private fun handleProxyGet(output: OutputStream) {
        val obj = JsonObject()
        val current = proxyConfig
        obj.addProperty("enabled", current?.enabled == true)
        obj.addProperty("type", current?.type ?: "http")
        obj.addProperty("host", current?.host ?: "")
        obj.addProperty("port", current?.port ?: 7890)
        obj.addProperty("hasAuth", current?.username?.isNotEmpty() == true)
        writeJson(output, 200, obj)
    }

    private fun handleProxySet(req: HttpReq, output: OutputStream) {
        val obj = try {
            JsonParser.parseString(String(req.body, StandardCharsets.UTF_8)).asJsonObject
        } catch (_: Exception) {
            writeJson(output, 400, JsonObject().apply { addProperty("error", "配置格式错误") })
            return
        }
        val enabled = runCatching { obj.get("enabled")?.asBoolean ?: false }.getOrDefault(false)
        if (!enabled) {
            applyProxy(null)
            writeJson(output, 200, JsonObject().apply { addProperty("ok", true) })
            return
        }
        val type = obj.get("type")?.asString?.lowercase(Locale.US).orEmpty()
        if (type != "http" && type != "socks") {
            writeJson(output, 400, JsonObject().apply { addProperty("error", "代理类型只能是 HTTP 或 SOCKS5") })
            return
        }
        val host = obj.get("host")?.asString?.trim().orEmpty()
        if (host.isEmpty() || host.length > 253 || host.any { it.isWhitespace() }) {
            writeJson(output, 400, JsonObject().apply { addProperty("error", "请填写代理地址") })
            return
        }
        val port = runCatching { obj.get("port")?.asInt ?: 0 }.getOrDefault(0)
        if (port !in 1..65535) {
            writeJson(output, 400, JsonObject().apply { addProperty("error", "端口需在 1 到 65535 之间") })
            return
        }
        val username = obj.get("username")?.asString?.trim().orEmpty()
        val password = if (username.isEmpty()) "" else {
            val submitted = obj.get("password")?.asString.orEmpty()
            // Passwords are write-only; an empty submission means the user left the field alone.
            if (submitted.isEmpty()) proxyConfig?.password.orEmpty() else submitted
        }
        applyProxy(NetworkProxy(type, host, port, username, password))
        writeJson(output, 200, JsonObject().apply { addProperty("ok", true) })
    }

    private fun isAuthorizedHeader(req: HttpReq): Boolean = req.headers["x-lumi-token"] == sessionKey

    private fun handleConfig(output: OutputStream) {
        val obj = JsonObject().apply {
            addProperty("token", sessionKey)
            addProperty("platform", "android")
            addProperty("version", appVersion)
            addProperty("arch", arch)
            addProperty("origin", origin)
        }
        writeResponse(
            output,
            200,
            mapOf("Content-Type" to "application/json; charset=utf-8", "Cache-Control" to "no-store"),
            gson.toJson(obj).toByteArray(StandardCharsets.UTF_8),
        )
    }

    private fun handleProxyFetch(req: HttpReq, output: OutputStream) {
        val json = try {
            JsonParser.parseString(String(req.body, StandardCharsets.UTF_8)).asJsonObject
        } catch (_: Exception) {
            writeResponse(output, 400, mapOf("Content-Type" to "text/plain"), "Invalid JSON".toByteArray())
            return
        }

        val url = json.get("url")?.asString ?: ""
        if (!isHttpUrl(url)) {
            writeResponse(output, 400, mapOf("Content-Type" to "text/plain"), "Invalid URL".toByteArray())
            return
        }
        val method = (json.get("method")?.asString ?: "GET").uppercase(Locale.US)
        val timeoutMs = json.get("timeoutMs")?.asLong?.coerceIn(1000L, 45_000L) ?: 8500L
        val followRedirects = if (json.has("followRedirects")) json.get("followRedirects").asBoolean else true
        val publicOnly = json.get("publicOnly")?.asBoolean == true
        val decompress = json.get("decompress")?.asString ?: "auto"
        val bodyStr = if (json.has("body") && !json.get("body").isJsonNull) json.get("body").asString else null

        val reqBuilder = Request.Builder().url(url)
        if (publicOnly && method != "GET" && method != "POST") {
            writeResponse(output, 400, emptyMap(), ByteArray(0))
            return
        }
        if (publicOnly && method == "POST" && bodyStr != null && bodyStr.toByteArray(StandardCharsets.UTF_8).size > MAX_ROUTE_BYTES) {
            writeResponse(output, 400, emptyMap(), ByteArray(0))
            return
        }
        val customHeaders = json.getAsJsonObject("headers")
        var contentType: String? = null
        if (customHeaders != null) {
            for (entry in customHeaders.entrySet()) {
                val k = entry.key
                if (publicOnly && !isPlaybackHeader(k, entry.value.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString.orEmpty())) continue
                val v = entry.value.asString
                if (k.equals("content-type", ignoreCase = true)) contentType = v
                reqBuilder.header(k, v)
            }
        }
        if (method == "POST") {
            val mediaType = (contentType ?: "application/json; charset=utf-8").toMediaTypeOrNull()
            reqBuilder.post((bodyStr ?: "").toRequestBody(mediaType))
        } else {
            reqBuilder.get()
        }

        val client = httpClient.newBuilder()
            .connectTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .followRedirects(followRedirects)
            .followSslRedirects(followRedirects)
            .build()

        val started = SystemClock.elapsedRealtime()
        try {
            val request = reqBuilder.build()
            val response = if (publicOnly) openPublic(request, timeoutMs, followRedirects) else client.newCall(request).execute()
            response.use { resp ->
                DiagLog.i("[fetch] ${url.substringBefore('?')} -> ${resp.code} in ${SystemClock.elapsedRealtime() - started}ms publicOnly=$publicOnly")
                val lowerHeaders = LinkedHashMap<String, String>()
                val setCookies = resp.headers("Set-Cookie")
                for (name in resp.headers.names()) {
                    val lower = name.lowercase(Locale.US)
                    if (lower == "set-cookie") continue
                    lowerHeaders[lower] = resp.header(name) ?: ""
                }
                if (setCookies.isNotEmpty()) {
                    lowerHeaders["set-cookie"] = setCookies.joinToString("; ")
                }

                var bytes = if (publicOnly) {
                    resp.body?.source()?.let { source ->
                        if (source.request(MAX_ROUTE_BYTES + 1L)) throw IOException("Upstream response too large")
                        source.readByteArray()
                    } ?: ByteArray(0)
                } else resp.body?.bytes() ?: ByteArray(0)
                if (!publicOnly && decompress == "br" && bytes.isNotEmpty()) {
                    val decoded = decompressBrotli(bytes)
                    if (decoded != null && decoded.isNotEmpty()) {
                        bytes = decoded
                    }
                }

                writeResponse(
                    output,
                    200,
                    mapOf(
                        "Content-Type" to "application/octet-stream",
                        "X-Upstream-Status" to resp.code.toString(),
                        "X-Upstream-Url" to resp.request.url.toString(),
                        "X-Upstream-Headers" to gson.toJson(lowerHeaders),
                        "Cache-Control" to "no-store",
                    ),
                    bytes,
                )
            }
        } catch (e: Exception) {
            DiagLog.w("[fetch] ${url.substringBefore('?')} -> failed after ${SystemClock.elapsedRealtime() - started}ms: ${describe(e)}")
            val msg = (e.message ?: "Network request failed").toByteArray(StandardCharsets.UTF_8)
            writeResponse(
                output,
                200,
                mapOf(
                    "Content-Type" to "text/plain; charset=utf-8",
                    "X-Upstream-Status" to "0",
                    "X-Upstream-Url" to url,
                    "Cache-Control" to "no-store",
                ),
                msg,
            )
        }
    }

    private fun handleImageProxy(req: HttpReq, output: OutputStream) {
        val rawUrl = req.query["u"]?.let { decodeBase64Url(it) } ?: ""
        if (!isHttpUrl(rawUrl)) {
            writeResponse(output, 400, mapOf("Content-Type" to "text/plain"), "Invalid image URL".toByteArray())
            return
        }
        val upstream = Request.Builder()
            .url(rawUrl)
            .header("Referer", "https://movie.douban.com/")
            .header(
                "User-Agent",
                "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
            )
            .header("Accept", "image/webp,image/apng,image/*,*/*;q=0.8")
            .build()

        try {
            httpClient.newCall(upstream).execute().use { resp ->
                val data = resp.body?.bytes() ?: ByteArray(0)
                val headers = LinkedHashMap<String, String>(corsHeaders()).apply {
                    put("Content-Type", resp.header("Content-Type") ?: "image/jpeg")
                    put("Cache-Control", "public, max-age=86400")
                }
                writeResponse(output, resp.code, headers, data)
            }
        } catch (_: Exception) {
            writeResponse(output, 502, corsHeaders(), "Bad Gateway".toByteArray())
        }
    }

    private fun handleRegisterPlaylist(req: HttpReq, output: OutputStream) {
        val text = String(req.body, StandardCharsets.UTF_8)
        if (text.isEmpty()) {
            writeResponse(output, 400, mapOf("Content-Type" to "text/plain"), "Empty playlist".toByteArray())
            return
        }
        val id = UUID.randomUUID().toString().lowercase(Locale.US)
        synchronized(playlistLock) {
            playlists[id] = text
        }
        writeResponse(
            output,
            200,
            mapOf("Content-Type" to "application/json; charset=utf-8", "Cache-Control" to "no-store"),
            "{\"id\":\"$id\"}".toByteArray(StandardCharsets.UTF_8),
        )
    }

    private fun handleGetPlaylist(req: HttpReq, output: OutputStream) {
        val tail = req.path.removePrefix("/__lumi/playlist/")
        val slash = tail.indexOf('/')
        if (slash <= 0 || tail.substring(0, slash) != sessionKey) {
            writeResponse(output, 401, mapOf("Content-Type" to "text/plain"), "Unauthorized".toByteArray())
            return
        }
        val id = tail.substring(slash + 1).removeSuffix(".m3u8")
        val text = synchronized(playlistLock) { playlists[id] }
        if (text == null) {
            writeResponse(output, 404, mapOf("Content-Type" to "text/plain"), "Not Found".toByteArray())
            return
        }
        val headers = LinkedHashMap<String, String>(corsHeaders()).apply {
            put("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8")
            put("Cache-Control", "no-store")
        }
        writeResponse(output, 200, headers, text.toByteArray(StandardCharsets.UTF_8))
    }

    private fun handleCasting(req: HttpReq, output: OutputStream) {
        val controller = casting
        if (controller == null || req.body.size > 16_384) {
            writeResponse(output, 400, emptyMap(), ByteArray(0))
            return
        }
        try {
            val action = req.path.removePrefix("/__lumi/cast/")
            val payload = JsonParser.parseString(req.body.toString(Charsets.UTF_8)).asJsonObject
            writeJson(output, 200, controller.handle(action, payload))
        } catch (_: Exception) {
            writeResponse(output, 502, emptyMap(), ByteArray(0))
        }
    }

    internal fun prepareCast(device: DlnaDevice, url: String, format: String): PreparedCast {
        val source = url.toHttpUrlOrNull()?.takeIf { isOwnMediaAddress(it) } ?: throw IOException("Invalid cast media")
        val media = synchronized(playlistLock) {
            when (format) {
                "hls" -> CastMedia(source, "application/vnd.apple.mpegurl",
                    castPlaylist(source) ?: throw IOException("Playlist expired"), ::castPlaylist, ::castSegment)
                "mp4" -> {
                    if (castSegment(source.toString()) == null) throw IOException("Unsupported cast media")
                    CastMedia(source, "video/mp4", null, ::castPlaylist, ::castSegment)
                }
                else -> throw IOException("Unsupported cast media")
            }
        }
        if (media.videoPaths.isEmpty()) throw IOException("Empty cast media")
        val fetched = CountDownLatch(1)
        val relay = CastRelay(device.link.address, device.peer) { socket -> serveCastMedia(socket, media, fetched) }
        return PreparedCast(relay.origin + media.path, media.mime, fetched, relay)
    }

    private fun isOwnMediaAddress(url: HttpUrl): Boolean = url.scheme == "http" && url.host == "127.0.0.1" && url.port == port &&
        url.username.isEmpty() && url.password.isEmpty() && url.fragment == null

    private fun castPlaylist(url: HttpUrl): String? {
        val prefix = "/__lumi/playlist/$sessionKey/"
        if (!isOwnMediaAddress(url) || url.query != null || !url.encodedPath.startsWith(prefix) || !url.encodedPath.endsWith(".m3u8")) return null
        val id = url.encodedPath.removePrefix(prefix).removeSuffix(".m3u8")
        return playlists[id]
    }

    private fun castSegment(reference: String): HttpUrl? = reference.toHttpUrlOrNull()?.takeIf { url ->
        isOwnMediaAddress(url) && url.encodedPath == "/__lumi/seg/$sessionKey" &&
            url.queryParameter("u")?.let(::decodeBase64Url)?.let(::isHttpUrl) == true
    }

    private fun serveCastMedia(socket: Socket, media: CastMedia, fetched: CountDownLatch) {
        socket.soTimeout = 4_000
        val req = readHttpRequest(BufferedInputStream(socket.getInputStream()), mediaOnly = true) ?: return
        val output = socket.getOutputStream()
        val playlist = media.playlists[req.path]
        val resource = media.resources[req.path]
        when {
            req.query.isNotEmpty() -> writeResponse(output, 404, emptyMap(), ByteArray(0))
            playlist != null -> {
                val headers = mapOf("Content-Type" to media.mime, "Cache-Control" to "no-store")
                if (req.method == "HEAD") writeResponseHeaders(output, 200, headers, playlist.size.toLong())
                else writeResponse(output, 200, headers, playlist)
            }
            resource != null -> {
                val query = resource.queryParameterNames.associateWith { resource.queryParameter(it).orEmpty() }
                handleSegmentProxy(req.copy(query = query), output, onMedia = {
                    if (req.path in media.videoPaths) fetched.countDown()
                }, castMime = if (media.playlists.isEmpty()) media.mime else null)
            }
            else -> writeResponse(output, 404, emptyMap(), ByteArray(0))
        }
    }

    private fun handleSegmentProxy(req: HttpReq, output: OutputStream, onMedia: (() -> Unit)? = null, castMime: String? = null) {
        val rawUrl = req.query["u"]?.let { decodeBase64Url(it) } ?: ""
        val publicOnly = req.query["public"] == "1"
        if (!isHttpUrl(rawUrl)) {
            writeResponse(output, 400, mapOf("Content-Type" to "text/plain"), "Invalid segment URL".toByteArray())
            return
        }
        val reqBuilder = Request.Builder()
            .url(rawUrl)
            .header(
                "User-Agent",
                "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
            )
        req.query["r"]?.let { decodeBase64Url(it) }?.takeIf { it.isNotEmpty() }?.let { ref ->
            reqBuilder.header("Referer", ref)
        }
        if (publicOnly) {
            req.query["a"]?.let { decodeBase64Url(it) }?.takeIf { it.length in 1..1024 && it.all { char -> char in ' '..'~' } }
                ?.let { reqBuilder.header("User-Agent", it) }
            req.query["accept"]?.let { decodeBase64Url(it) }?.takeIf { it.length in 1..1024 && it.all { char -> char in ' '..'~' } }
                ?.let { reqBuilder.header("Accept", it) }
        }
        val customHeaders = req.query["h"]?.let(::decodeBase64Url)?.let { encoded ->
            runCatching { JsonParser.parseString(encoded).asJsonObject }.getOrNull()
        }
        customHeaders?.entrySet()?.take(64)?.forEach { (key, value) ->
            val text = value.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString.orEmpty()
            if (isPlaybackHeader(key, text)) reqBuilder.header(key, text)
        }
        req.headers["range"]?.let { range ->
            reqBuilder.header("Range", range)
        }
        if (req.method == "HEAD") reqBuilder.head()

        val request = reqBuilder.build()
        // Segment requests fail for two very different reasons: the address is unreachable, or the
        // player moved on and tore its own stream down. Only the first belongs in the log.
        val response = try {
            if (publicOnly) openPublic(request) else httpClient.newCall(request).execute()
        } catch (error: Exception) {
            if (!isCancellation(error)) {
                DiagLog.w("[seg] ${request.url.host} -> failed: ${describe(error)}")
            }
            writeResponse(output, 502, corsHeaders(), "Upstream segment error".toByteArray())
            return
        }
        try {
            response.use { resp ->
                if (publicOnly && (resp.code in 300..399 || resp.header("Content-Type").orEmpty().contains("mpegurl", ignoreCase = true))) {
                    throw IOException("Invalid media response")
                }
                val body = resp.body
                val contentLength = resp.header("Content-Length")?.toLongOrNull() ?: body?.contentLength() ?: -1L
                val range = if (resp.code == 200 && resp.header("Content-Encoding") == null) {
                    boundedRange(req.headers["range"], contentLength)
                } else null
                val status = if (range != null) 206 else resp.code
                val length = range?.let { it.last - it.first + 1 } ?: contentLength
                val headers = LinkedHashMap<String, String>(corsHeaders()).apply {
                    put("Content-Type", castMime ?: resp.header("Content-Type") ?: "video/mp2t")
                    put("Accept-Ranges", "bytes")
                    resp.header("Content-Range")?.let { put("Content-Range", it) }
                    if (range != null) put("Content-Range", "bytes ${range.first}-${range.last}/${if (contentLength >= 0L) contentLength.toString() else "*"}")
                    put("Cache-Control", "no-store")
                }
                if (req.method == "HEAD") {
                    writeResponseHeaders(output, status, headers, length)
                } else if (body != null && (length >= 0L || publicOnly || onMedia != null)) {
                    if (resp.isSuccessful) onMedia?.invoke()
                    writeStreamingResponse(output, status, headers, length, body.byteStream(), range?.first ?: 0L)
                } else {
                    writeResponse(output, resp.code, headers, body?.bytes() ?: ByteArray(0))
                }
            }
        } catch (_: Exception) {
            writeResponse(output, 502, corsHeaders(), "Upstream segment error".toByteArray())
        }
    }

    /**
     * Exception chain of a failed upstream call. OkHttp reports the address it gave up on
     * ("failed to connect to /104.21.63.2 (port 443) after 5000ms"), which is what separates a
     * blackholed route from a source that is simply down.
     */
    /** A stream the player abandoned on purpose must not be reported as a network failure. */
    private fun isCancellation(error: Throwable): Boolean {
        var current: Throwable? = error
        var depth = 0
        while (current != null && depth < 4) {
            if (current is InterruptedException) return true
            val message = current.message.orEmpty()
            if (message.contains("Canceled") || message.contains("Socket closed")) return true
            current = current.cause
            depth++
        }
        return false
    }

    private fun describe(error: Throwable): String {
        val builder = StringBuilder()
        var current: Throwable? = error
        var depth = 0
        while (current != null && depth < 4) {
            if (depth > 0) builder.append(" <- ")
            builder.append(current.javaClass.simpleName)
            val message = current.message
            if (!message.isNullOrBlank()) builder.append(": ").append(message)
            if (current.cause === current) break
            current = current.cause
            depth++
        }
        return builder.toString()
    }

    private fun openPublic(initial: Request, timeoutMs: Long? = null, followRedirects: Boolean = true): Response {
        val deadline = timeoutMs?.let { System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(it) }
        var request = initial
        repeat(6) {
            if (!isPublicRouteUrl(request.url)) throw IOException("Non-public upstream URL")
            val client = if (deadline == null) publicClient else {
                val remaining = deadline - System.nanoTime()
                if (remaining <= 0) throw IOException("Upstream request timed out")
                publicClient.newBuilder().callTimeout(maxOf(1L, TimeUnit.NANOSECONDS.toMillis(remaining)), TimeUnit.MILLISECONDS).build()
            }
            val response = client.newCall(request).execute()
            val location = response.header("Location")
            if (!followRedirects || response.code !in REDIRECTS || location == null) return response
            response.close()
            val next = request.url.resolve(location) ?: throw IOException("Invalid upstream redirect")
            val nextBuilder = request.newBuilder().url(next)
            if (next.scheme != request.url.scheme || next.host != request.url.host || next.port != request.url.port) {
                nextBuilder.removeHeader("Cookie").removeHeader("Authorization")
            }
            if (response.code == 303 || (response.code in setOf(301, 302) && request.method == "POST")) {
                nextBuilder.get()
            }
            request = nextBuilder.build()
        }
        throw IOException("Too many upstream redirects")
    }

    private fun handleStorage(req: HttpReq, output: OutputStream) {
        val key = urlDecode(req.path.removePrefix("/__lumi/storage/"))
        if (!isValidStorageKey(key)) {
            writeResponse(output, 400, mapOf("Content-Type" to "text/plain"), "Invalid key".toByteArray())
            return
        }
        val target = File(storageRoot, "$key.json")
        when (req.method) {
            "GET" -> {
                try {
                    val contents = target.readBytes()
                    writeResponse(output, 200, mapOf("Content-Type" to "application/json; charset=utf-8", "Cache-Control" to "no-store"), contents)
                } catch (error: IOException) {
                    val missing = error is FileNotFoundException && !target.exists() && storageRoot.isDirectory &&
                        storageRoot.list()?.contains(target.name) == false
                    writeResponse(output, if (missing) 404 else 500, mapOf("Content-Type" to "text/plain"), ByteArray(0))
                }
            }
            "PUT" -> {
                try {
                    storageRoot.mkdirs()
                    val tmp = File.createTempFile("lumi-", ".tmp", storageRoot)
                    try {
                        FileOutputStream(tmp).use {
                            it.write(req.body)
                            it.fd.sync()
                        }
                        replaceStorageFile(tmp, target)
                    } finally {
                        tmp.delete()
                    }
                    writeResponse(output, 204, emptyMap(), ByteArray(0))
                } catch (e: Exception) {
                    writeResponse(output, 500, mapOf("Content-Type" to "text/plain"), "Write failed".toByteArray())
                }
            }
            else -> writeResponse(output, 405, mapOf("Content-Type" to "text/plain"), "Method Not Allowed".toByteArray())
        }
    }

    @SuppressLint("NewApi") // SDK 0 is used by the local JVM test stubs.
    private fun replaceStorageFile(source: File, target: File) {
        if (Build.VERSION.SDK_INT == 0 || Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Files.move(source.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE)
        } else if (!source.renameTo(target)) {
            throw IOException("Cannot replace storage file")
        }
    }

    private fun handleNativeAction(req: HttpReq, output: OutputStream) {
        val name = req.path.removePrefix("/__lumi/native/")
        val payload = try {
            JsonParser.parseString(String(req.body, StandardCharsets.UTF_8)).asJsonObject
        } catch (_: Exception) {
            JsonObject()
        }
        onNativeAction?.invoke(NativeAction(name, payload))
        writeResponse(output, 204, emptyMap(), ByteArray(0))
    }

    private fun handleUpdateDownload(req: HttpReq, output: OutputStream) {
        val currentUpdater = updater
        if (currentUpdater == null) {
            writeJson(output, 501, JsonObject().apply { addProperty("status", "unsupported") })
            return
        }
        val json = try {
            JsonParser.parseString(String(req.body, StandardCharsets.UTF_8)).asJsonObject
        } catch (_: Exception) {
            writeJson(output, 400, JsonObject().apply { addProperty("status", "error"); addProperty("error", "Invalid JSON") })
            return
        }
        val asset = UpdateAsset(
            name = json.get("name")?.asString ?: "",
            url = json.get("url")?.asString ?: "",
            size = json.get("size")?.asLong ?: 0L,
            sha256 = (json.get("sha256")?.asString ?: "").lowercase(Locale.US),
        )
        if (!MobileUpdater.validateAsset(asset)) {
            writeJson(output, 400, JsonObject().apply { addProperty("status", "error"); addProperty("error", "Invalid asset") })
            return
        }
        val snapshot = currentUpdater.startDownload(asset)
        writeJson(output, 200, snapshotToJson(snapshot))
    }

    private fun handleUpdateStatus(output: OutputStream) {
        val currentUpdater = updater
        if (currentUpdater == null) {
            writeJson(output, 501, JsonObject().apply { addProperty("status", "unsupported") })
            return
        }
        writeJson(output, 200, snapshotToJson(currentUpdater.status()))
    }

    private fun handleUpdateInstall(output: OutputStream) {
        val currentUpdater = updater
        val installer = onInstallApk
        if (currentUpdater == null || installer == null) {
            writeJson(output, 501, JsonObject().apply { addProperty("status", "unsupported") })
            return
        }
        val apkFile = currentUpdater.verifiedReadyFile()
        if (apkFile == null) {
            writeJson(output, 409, JsonObject().apply { addProperty("status", "not-ready") })
            return
        }
        val result = installer.invoke(apkFile)
        val statusCode = if (result == "launched" || result == "permission") 200 else 500
        writeJson(output, statusCode, JsonObject().apply { addProperty("status", result) })
    }

    private fun snapshotToJson(snapshot: UpdateStateSnapshot): JsonObject = JsonObject().apply {
        addProperty("status", snapshot.status)
        snapshot.name?.let { addProperty("name", it) }
        addProperty("transferred", snapshot.transferred)
        addProperty("total", snapshot.total)
        snapshot.error?.let { addProperty("error", it) }
    }

    private fun writeJson(output: OutputStream, status: Int, obj: JsonObject) {
        writeResponse(
            output,
            status,
            mapOf("Content-Type" to "application/json; charset=utf-8", "Cache-Control" to "no-store"),
            gson.toJson(obj).toByteArray(StandardCharsets.UTF_8),
        )
    }

    private fun handleStatic(req: HttpReq, output: OutputStream) {
        val rawPath = urlDecode(if (req.path == "/" || req.path.isEmpty()) "/index.html" else req.path)
        if (rawPath.contains("..") || rawPath.contains('\\')) {
            writeResponse(output, 403, mapOf("Content-Type" to "text/plain"), "Forbidden".toByteArray())
            return
        }
        val clean = rawPath.removePrefix("/")
        val bytes = staticAssetProvider(clean)
        if (bytes == null) {
            writeResponse(output, 404, mapOf("Content-Type" to "text/plain"), "Not Found".toByteArray())
            return
        }
        val ext = clean.substringAfterLast('.', "").lowercase(Locale.US)
        val cache = if (clean.startsWith("assets/")) "public, max-age=31536000, immutable" else "no-cache"
        writeResponse(
            output,
            200,
            mapOf("Content-Type" to mimeType(ext), "Cache-Control" to cache),
            if (req.method == "HEAD") ByteArray(0) else bytes,
        )
    }

    private fun corsHeaders(): Map<String, String> = mapOf(
        "Access-Control-Allow-Origin" to "*",
        "Access-Control-Allow-Methods" to "GET, POST, PUT, OPTIONS",
        "Access-Control-Allow-Headers" to "Content-Type, X-Lumi-Token, Range",
    )

    private fun writeResponse(output: OutputStream, status: Int, headers: Map<String, String>, body: ByteArray) {
        try {
            writeResponseHeaders(output, status, headers, body.size.toLong())
            if (body.isNotEmpty()) output.write(body)
            output.flush()
        } catch (_: Exception) {
            // The requesting page navigated, sought, or switched sources and closed its socket.
        }
    }

    private fun writeResponseHeaders(output: OutputStream, status: Int, headers: Map<String, String>, length: Long) {
        val sb = StringBuilder()
        sb.append("HTTP/1.1 ").append(status).append(' ').append(reasonPhrase(status)).append("\r\n")
        for ((k, v) in headers) {
            sb.append(k).append(": ").append(v.replace("\r", "").replace("\n", "")).append("\r\n")
        }
        if (length >= 0) sb.append("Content-Length: ").append(length).append("\r\n")
        sb.append("Connection: close\r\n\r\n")
        output.write(sb.toString().toByteArray(StandardCharsets.UTF_8))
    }

    private fun writeStreamingResponse(
        output: OutputStream,
        status: Int,
        headers: Map<String, String>,
        contentLength: Long,
        stream: java.io.InputStream,
        skip: Long,
    ) {
        try {
            writeResponseHeaders(output, status, headers, contentLength)
            val buffer = ByteArray(16_384)
            var offset = skip
            while (offset > 0L) {
                val n = stream.read(buffer, 0, minOf(offset, buffer.size.toLong()).toInt())
                if (n <= 0) return
                offset -= n
            }
            var remaining = contentLength
            while (remaining != 0L) {
                val count = if (remaining < 0L) buffer.size else minOf(remaining, buffer.size.toLong()).toInt()
                val n = stream.read(buffer, 0, count)
                if (n <= 0) break
                output.write(buffer, 0, n)
                if (remaining > 0L) remaining -= n
            }
            output.flush()
        } catch (_: Exception) {
            // Aborted by the player after a seek or source switch; drop the rest of this transfer.
        }
    }

    companion object {
        internal const val TAG = "LumiMobile"
        private val CLOSED_RANGE = Regex("bytes=(\\d+)-(\\d+)")

        private fun boundedRange(header: String?, total: Long): LongRange? {
            val match = CLOSED_RANGE.matchEntire(header ?: return null) ?: return null
            val start = match.groupValues[1].toLongOrNull() ?: return null
            val end = match.groupValues[2].toLongOrNull() ?: return null
            return (start..end).takeIf { end >= start && end - start < Long.MAX_VALUE && (total < 0L || end < total) }
        }

        private val KEY_REGEX = Regex("^[A-Za-z0-9._-]{1,64}$")
        private val LOCAL_SUFFIX = Regex("(?:^|\\.)(localhost|local|internal|home|lan|test|invalid|onion)$")
        private val PLAYBACK_HEADER_NAME = Regex("[!#$%&'*+.^_`|~a-z0-9-]+")
        private val BLOCKED_PLAYBACK_HEADER = Regex("^(host$|connection$|content-length$|transfer-encoding$|proxy-|x-lumi-|x-forwarded-|x-real-ip$|forwarded$|keep-alive$|te$|trailer$|upgrade$)")
        private fun isPlaybackHeader(key: String, value: String): Boolean {
            val name = key.lowercase(Locale.US)
            val limit = if (name == "cookie" || name == "authorization") 16_384 else 1024
            return PLAYBACK_HEADER_NAME.matches(name) && !BLOCKED_PLAYBACK_HEADER.containsMatchIn(name) &&
                value.length in 1..limit && value.all { it in ' '..'~' }
        }
        private val REDIRECTS = setOf(301, 302, 303, 307, 308)
        private const val MAX_ROUTE_BYTES = 2 * 1024 * 1024

        internal fun isIpLiteral(raw: String): Boolean {
            val host = raw.trimEnd('.').trimStart('[').trimEnd(']')
            return ':' in host || (host.isNotEmpty() && host.all { it.isDigit() || it == '.' })
        }

        internal fun isPublicRouteUrl(url: HttpUrl): Boolean {
            val host = url.host.trimEnd('.')
            if (url.username.isNotEmpty() || url.password.isNotEmpty() || url.toString().length > 4096 ||
                LOCAL_SUFFIX.containsMatchIn(host) || ('.' !in host && ':' !in host)) return false
            if (isIpLiteral(host)) {
                return isPublicAddress(InetAddress.getByName(host), allowFakeIp = false)
            }
            return true
        }

        internal fun isPublicAddress(address: InetAddress, allowFakeIp: Boolean = false): Boolean {
            val bytes = address.address
            val a = bytes[0].toInt() and 0xff
            val b = bytes[1].toInt() and 0xff
            val c = bytes[2].toInt() and 0xff
            val d = bytes[3].toInt() and 0xff
            if (bytes.size == 4) {
                return a in 1..223 && a != 10 && a != 127 && !(a == 100 && b in 64..127) &&
                    !(a == 169 && b == 254) && !(a == 172 && b in 16..31) &&
                    !(a == 192 && b == 168) && (allowFakeIp || !(a == 198 && b in 18..19))
            }
            if (bytes.size == 16) {
                val isV4Mapped = (0..9).all { bytes[it].toInt() == 0 } &&
                    (bytes[10].toInt() and 0xff) == 0xff && (bytes[11].toInt() and 0xff) == 0xff
                val isNat64 = a == 0x00 && b == 0x64 && c == 0xff && d == 0x9b && (4..11).all { bytes[it].toInt() == 0 }
                if (isV4Mapped || isNat64) {
                    return isPublicAddress(InetAddress.getByAddress(bytes.copyOfRange(12, 16)), allowFakeIp)
                }
            }
            return a in 0x20..0x3f && !(a == 0x20 && b == 2) &&
                !(a == 0x20 && b == 1 && ((c == 0x0d && d == 0xb8) || (c == 0 && d == 0)))
        }

        fun generateSecret(): String {
            val bytes = ByteArray(24)
            SecureRandom().nextBytes(bytes)
            val sb = StringBuilder(48)
            for (b in bytes) sb.append(String.format(Locale.US, "%02x", b))
            return sb.toString()
        }

        fun isValidStorageKey(key: String): Boolean = KEY_REGEX.matches(key) && key != "." && !key.contains("..")

        fun isHttpUrl(url: String): Boolean {
            val lower = url.lowercase(Locale.US)
            return lower.startsWith("http://") || lower.startsWith("https://")
        }

        fun decompressBrotli(input: ByteArray): ByteArray? = try {
            BrotliInputStream(ByteArrayInputStream(input)).use { brotli ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(16_384)
                while (true) {
                    val n = brotli.read(buf)
                    if (n <= 0) break
                    out.write(buf, 0, n)
                }
                out.toByteArray()
            }
        } catch (_: Exception) {
            null
        }

        fun decodeBase64Url(input: String): String? {
            if (input.isEmpty()) return ""
            val out = ByteArrayOutputStream((input.length * 3) / 4 + 2)
            var buffer = 0
            var bits = 0
            for (ch in input) {
                val value = when (ch) {
                    in 'A'..'Z' -> ch.code - 'A'.code
                    in 'a'..'z' -> ch.code - 'a'.code + 26
                    in '0'..'9' -> ch.code - '0'.code + 52
                    '-', '+' -> 62
                    '_', '/' -> 63
                    '=' -> break
                    else -> continue
                }
                buffer = (buffer shl 6) or value
                bits += 6
                if (bits >= 8) {
                    bits -= 8
                    out.write((buffer shr bits) and 0xFF)
                }
            }
            return String(out.toByteArray(), StandardCharsets.UTF_8)
        }

        private fun urlDecode(value: String): String = try {
            URLDecoder.decode(value, "UTF-8")
        } catch (_: Exception) {
            value
        }

        fun mimeType(ext: String): String = when (ext) {
            "html" -> "text/html; charset=utf-8"
            "js", "mjs" -> "application/javascript; charset=utf-8"
            "css" -> "text/css; charset=utf-8"
            "json" -> "application/json; charset=utf-8"
            "svg" -> "image/svg+xml"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "woff2" -> "font/woff2"
            "tsv" -> "text/tab-separated-values; charset=utf-8"
            "m3u8" -> "application/vnd.apple.mpegurl; charset=utf-8"
            else -> "application/octet-stream"
        }

        fun reasonPhrase(status: Int): String = when (status) {
            200 -> "OK"
            204 -> "No Content"
            206 -> "Partial Content"
            400 -> "Bad Request"
            401 -> "Unauthorized"
            403 -> "Forbidden"
            404 -> "Not Found"
            405 -> "Method Not Allowed"
            409 -> "Conflict"
            500 -> "Internal Server Error"
            501 -> "Not Implemented"
            502 -> "Bad Gateway"
            else -> "OK"
        }
    }
}
