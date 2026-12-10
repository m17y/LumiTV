package app.panda.tv.tvbox

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import app.panda.tv.model.Json
import app.panda.tv.net.PublicNetwork
import okhttp3.Dns
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.ByteArrayInputStream
import java.io.IOException
import java.net.URI
import java.net.UnknownHostException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

internal fun TvBoxSite.isJavaScript() = type == 3 && Regex("\\.m?js(?:$|[?#])", RegexOption.IGNORE_CASE).containsMatchIn(api)

/** The WebView loads only bundled host code. Downloaded scripts execute inside QuickJS WASM. */
internal class TvBoxJsRuntime(private val context: Context) {
    private val main = Handler(Looper.getMainLooper())
    private val lock = Any()
    private var browser: WebView? = null
    private var ready: CountDownLatch? = null
    private var loadError: String? = null
    private var closed = false
    private class PendingReply {
        private val latch = CountDownLatch(1)
        private var value = ""
        private var error: Throwable? = null
        val isDone get() = latch.count == 0L

        @Synchronized fun complete(text: String) {
            if (isDone) return
            value = text
            latch.countDown()
        }

        @Synchronized fun completeExceptionally(failure: Throwable) {
            if (isDone) return
            error = failure
            latch.countDown()
        }

        fun get(timeout: Long, unit: TimeUnit): String {
            if (!latch.await(timeout, unit)) throw IOException("TVBox JavaScript 调用超时")
            error?.let { throw it }
            return value
        }
    }
    private val pending = ConcurrentHashMap<String, PendingReply>()
    private val requests = ConcurrentHashMap<Call, Boolean>()
    private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .callTimeout(15, TimeUnit.SECONDS)
        .dns(object : Dns {
            override fun lookup(hostname: String) = Dns.SYSTEM.lookup(hostname).also { addresses ->
                val allowFakeIp = !PublicNetwork.isIpLiteral(hostname)
                if (addresses.isEmpty() || addresses.any { !PublicNetwork.isPublicAddress(it.hostAddress.orEmpty(), allowFakeIp = allowFakeIp) }) throw UnknownHostException(PublicNetwork.NOT_PUBLIC)
            }
        }).build()

    class Bridge(private val owner: TvBoxJsRuntime, private val loaded: CountDownLatch) {
        @JavascriptInterface fun ready() { synchronized(owner.lock) { if (!owner.closed && owner.ready === loaded) loaded.countDown() } }
        @JavascriptInterface fun complete(id: String, text: String, error: String) {
            owner.pending.remove(id)?.let { reply ->
                if (error.isNotEmpty()) reply.completeExceptionally(IOException(error.take(500)))
                else if (text.length > MAX_BYTES) reply.completeExceptionally(IOException("TVBox 脚本响应超出限制"))
                else reply.complete(text)
            }
        }
        @JavascriptInterface fun request(url: String, options: String): String = try {
            require(options.length <= MAX_BYTES) { "TVBox 请求超出限制" }
            owner.fetch(url, Json.parseObject(options))
        } catch (error: Exception) { Json.stringify(mapOf("error" to (error.message ?: "TVBox 网络请求失败"))) }
    }

    @SuppressLint("SetJavaScriptEnabled")
    fun run(source: Map<String, Any?>, call: Map<String, Any?>): String {
        check(Looper.myLooper() != Looper.getMainLooper()) { "TVBox scripts must run off the UI thread" }
        val loaded = synchronized(lock) {
            check(!closed) { "TVBox JavaScript 引擎已关闭" }
            ready ?: CountDownLatch(1).also { latch ->
                ready = latch
                loadError = null
                main.post {
                    if (synchronized(lock) { closed || ready !== latch }) return@post
                    runCatching {
                        val view = WebView(context.applicationContext)
                        val attached = synchronized(lock) {
                            if (closed || ready !== latch) false else { browser = view; true }
                        }
                        if (!attached) { view.destroy(); return@post }
                        view.settings.apply {
                            javaScriptEnabled = true
                            allowFileAccess = false
                            allowContentAccess = false
                            domStorageEnabled = false
                            setSupportMultipleWindows(false)
                        }
                        view.addJavascriptInterface(Bridge(this, latch), "pandaJs")
                        view.webViewClient = object : WebViewClient() {
                            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
                            @Suppress("DEPRECATION")
                            override fun shouldOverrideUrlLoading(view: WebView, url: String) = true
                            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                                val address = request.url
                                val path = address.path.orEmpty().trimStart('/')
                                if (address.scheme != "https" || address.host != HOST || request.method != "GET" ||
                                    !path.matches(Regex("[A-Za-z0-9_./-]+")) || path.split('/').any { it == ".." }) return emptyResponse()
                                return runCatching {
                                    val mime = when (path.substringAfterLast('.')) {
                                        "html" -> "text/html"; "js" -> "text/javascript"; "wasm" -> "application/wasm"; else -> "application/octet-stream"
                                    }
                                    WebResourceResponse(mime, "UTF-8", context.assets.open("tvbox-js/$path"))
                                }.getOrElse { emptyResponse() }
                            }
                        }
                        view.loadUrl("https://$HOST/index.html")
                    }.onFailure { synchronized(lock) { if (ready === latch) loadError = it.message }; latch.countDown() }
                }
            }
        }
        check(loaded.await(10, TimeUnit.SECONDS)) { "TVBox JavaScript 引擎加载超时，请检查系统 WebView" }
        synchronized(lock) { loadError?.let { throw IOException("TVBox JavaScript 引擎加载失败: $it") } }
        val id = UUID.randomUUID().toString()
        val result = PendingReply()
        synchronized(lock) {
            check(!closed && ready === loaded) { "TVBox JavaScript 引擎已关闭" }
            pending[id] = result
        }
        main.post {
            synchronized(lock) { browser.takeIf { !closed && pending[id] === result } }?.evaluateJavascript("window.pandaJsRun(${Json.stringify(id)},${Json.stringify(source)},${Json.stringify(call)})", null)
                ?: result.completeExceptionally(IOException("TVBox JavaScript 引擎已关闭"))
        }
        return try { result.get(45, TimeUnit.SECONDS) } finally {
            pending.remove(id)
            if (!result.isDone) main.post { synchronized(lock) { browser }?.evaluateJavascript("window.pandaJsCancel(${Json.stringify(id)})", null) }
        }
    }

    private fun fetch(url: String, options: Map<String, Any?>): String {
        var address = url
        var method = if (options["method"] == "POST") "POST" else "GET"
        val rawBody = Json.text(options["body"]).orEmpty()
        require(rawBody.length <= MAX_BYTES) { "TVBox 请求超出限制" }
        var headers = Json.row(options["headers"]).mapNotNull { (key, value) ->
            if (value is String && !key.startsWith("X-Panda-", true) && !"$key$value".contains(Regex("[\\r\\n]"))) key to value else null
        }.toMap()
        repeat(6) {
            PublicNetwork.validatePublicUrl(address)
            val request = Request.Builder().url(address).apply {
                headers.forEach { (key, value) -> header(key, value) }
                if (method == "POST") post(rawBody.toRequestBody(headers.entries.firstOrNull { it.key.equals("Content-Type", true) }?.value?.toMediaTypeOrNull()))
            }.build()
            val network = client.newCall(request)
            synchronized(lock) {
                check(!closed) { "TVBox JavaScript 引擎已关闭" }
                requests[network] = true
            }
            try { network.execute().use { response ->
                val location = response.header("Location")
                if (response.code in setOf(301, 302, 303, 307, 308) && location != null) {
                    val next = PublicNetwork.resolveUrl(address, location)
                    if (URI(next).authority != URI(address).authority) headers = headers.filterKeys { !it.equals("Authorization", true) && !it.equals("Cookie", true) }
                    if (response.code in setOf(301, 302, 303)) method = "GET"
                    address = next
                } else {
                    val bytes = response.body?.byteStream()?.let { PublicNetwork.readLimited(it, -1, MAX_BYTES) } ?: ByteArray(0)
                    return Json.stringify(mapOf("text" to bytes.toString(Charsets.UTF_8), "url" to address,
                        "status" to response.code, "headers" to response.headers.toMultimap().mapValues { it.value.joinToString(", ") }))
                }
            } } finally { requests.remove(network) }
        }
        throw IOException("TVBox 请求重定向次数过多")
    }

    fun close() {
        val view = synchronized(lock) {
            closed = true
            loadError = "TVBox 线路已更新"
            ready?.countDown()
            ready = null
            requests.keys.forEach { it.cancel() }
            pending.values.forEach { it.completeExceptionally(IOException("TVBox 线路已更新")) }
            pending.clear()
            browser.also { browser = null }
        }
        main.post { view?.let { it.stopLoading(); it.removeJavascriptInterface("pandaJs"); it.destroy() } }
    }

    companion object {
        private const val HOST = "panda-tvbox.invalid"
        private const val MAX_BYTES = 2 * 1024 * 1024
        private fun emptyResponse() = WebResourceResponse("text/plain", "UTF-8", ByteArrayInputStream(ByteArray(0)))
    }
}
