package app.lumi.tv.hongguo

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import app.lumi.tv.model.Json
import app.lumi.tv.net.PublicDns
import app.lumi.tv.net.PublicNetwork
import app.lumi.tv.net.TlsCompat
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPInputStream

/**
 * 红果实验在 TV 里的 WebView 宿主：同一份 openhongguo Go wasm（和手机 hongguo-wasm.ts 一样），
 * 只是把 wasm 需要的网络请求、设备档案和调用结果经 lumiHongguoBridge 交给 Kotlin。
 * 页面和 wasm 只从 https://lumi-hongguo.invalid/ 这个假地址的本地 asset 提供。
 */
internal class HongguoWasmHost(context: Context) {
    private val context = context.applicationContext
    private val main = Handler(Looper.getMainLooper())
    private val lock = Any()
    private var browser: WebView? = null
    private var ready: CountDownLatch? = null
    private var loadError: String? = null
    private var closed = false
    private val pending = ConcurrentHashMap<String, PendingReply>()
    private val profileFile = File(this.context.filesDir, "hongguo-profile.json")

    private class PendingReply {
        private val latch = CountDownLatch(1)
        private var value = ""
        private var error: Throwable? = null
        val isDone: Boolean get() = latch.count == 0L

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
            if (!latch.await(timeout, unit)) throw HongguoError("红果接口超时", "TIMEOUT")
            error?.let { throw it }
            return value
        }
    }

    private fun jsLiteral(value: String): String =
        Json.stringify(value).replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")

    private inner class Bridge {
        @JavascriptInterface fun ready() {
            synchronized(lock) { ready }?.countDown()
        }

        @JavascriptInterface fun fail(message: String) {
            synchronized(lock) { loadError = message.take(600) }
            synchronized(lock) { ready }?.countDown()
        }

        @JavascriptInterface fun log(line: String) { Log.i(TAG, line.take(4000)) }

        @JavascriptInterface fun profileLoad(): String = try {
            if (profileFile.exists()) profileFile.readText(Charsets.UTF_8) else ""
        } catch (_: Exception) { "" }

        @JavascriptInterface fun profileSave(json: String) {
            try {
                val tmp = File(profileFile.parentFile, profileFile.name + ".tmp")
                tmp.writeText(json, Charsets.UTF_8)
                if (!tmp.renameTo(profileFile)) { profileFile.writeText(json, Charsets.UTF_8); tmp.delete() }
            } catch (error: Exception) { Log.w(TAG, "profile save failed: ${error.message}") }
        }

        @JavascriptInterface fun profileReset() {
            try { profileFile.delete() } catch (_: Exception) {}
        }

        @JavascriptInterface fun transportRequest(id: String, requestJson: String) {
            Thread({
                try {
                    val result = doTransport(requestJson)
                    main.post {
                        synchronized(lock) { browser }?.evaluateJavascript(
                            "window.__lumiHongguoTransportResult(" + jsLiteral(id) + "," + jsLiteral(result) + ")", null)
                    }
                } catch (error: Throwable) {
                    main.post {
                        synchronized(lock) { browser }?.evaluateJavascript(
                            "window.__lumiHongguoTransportError(" + jsLiteral(id) + "," + jsLiteral(error.message ?: "红果网络请求失败") + ")", null)
                    }
                }
            }, "lumi-hongguo-transport").start()
        }

        @JavascriptInterface fun callResult(id: String, json: String) {
            pending.remove(id)?.complete(json)
        }

        @JavascriptInterface fun callError(id: String, errorJson: String) {
            val row = try { Json.row(Json.parse(errorJson)) } catch (_: Exception) { emptyMap() }
            val message = (row["message"] as? String)?.takeIf { it.isNotBlank() } ?: "红果接口出错了"
            val code = (row["code"] as? String) ?: "UNKNOWN"
            pending.remove(id)?.completeExceptionally(HongguoError(message, code))
        }
    }

    private val transportClient: OkHttpClient = OkHttpClient.Builder()
        .protocols(listOf(Protocol.HTTP_1_1))
        .dns(PublicDns)
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .callTimeout(50, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .retryOnConnectionFailure(true)
        .let { builder -> TlsCompat.currentTls()?.let { (factory, trust) -> builder.sslSocketFactory(factory, trust) } ?: builder }
        .build()

    /** 红果 SDK 的 transport：request 里 body 是 base64，回的是同一份 JSON 契约。 */
    private fun doTransport(requestJson: String): String {
        val req = Json.row(Json.parse(requestJson))
        val url = (req["url"] as? String).orEmpty()
        if (url.isEmpty()) throw HongguoError("红果请求地址为空")
        PublicNetwork.validatePublicUrl(url)
        val method = ((req["method"] as? String) ?: "GET").uppercase(Locale.US)
        val headers = Json.row(req["headers"]).entries.mapNotNull { (key, value) ->
            if (value is String && !key.contains('\n') && !value.contains('\n')) key to value else null
        }.toList()
        val bodyB64 = (req["body"] as? String).orEmpty()
        val body = if (bodyB64.isNotEmpty()) Base64.decode(bodyB64, Base64.DEFAULT) else ByteArray(0)
        if (body.size > MAX_REQUEST) throw HongguoError("红果请求体过大")
        val builder = Request.Builder().url(url)
        for ((key, value) in headers) builder.header(key, value)
        if (method == "GET" || method == "HEAD") builder.method(method, null)
        else builder.method(method, body.toRequestBody(headers.firstOrNull { it.first.equals("content-type", true) }?.second?.toMediaTypeOrNull()))
        transportClient.newCall(builder.build()).execute().use { response ->
            val bytes = response.body?.byteStream()?.let { PublicNetwork.readLimited(it, -1, MAX_BODY) } ?: ByteArray(0)
            val outHeaders = LinkedHashMap<String, String>()
            for ((name, values) in response.headers.toMultimap()) {
                if (name.equals("set-cookie", true) || name.equals("cookie", true)) continue
                outHeaders[name.lowercase(Locale.US)] = values.joinToString(", ")
            }
            val cookies = LinkedHashMap<String, String>()
            for (line in response.headers.values("Set-Cookie")) {
                val pair = line.substringBefore(';')
                val at = pair.indexOf('=')
                if (at > 0) cookies[pair.substring(0, at).trim()] = pair.substring(at + 1).trim()
            }
            return Json.stringify(mapOf(
                "status" to response.code,
                "headers" to outHeaders,
                "cookies" to cookies,
                "body" to Base64.encodeToString(bytes, Base64.NO_WRAP),
            ))
        }
    }

    private fun ensureLoaded() {
        val latch = synchronized(lock) {
            check(!closed) { "红果实验的引擎已关闭" }
            ready ?: CountDownLatch(1).also { fresh ->
                ready = fresh
                loadError = null
                main.post { createBrowser(fresh) }
            }
        }
        if (!latch.await(30, TimeUnit.SECONDS)) throw HongguoError("红果实验的引擎加载超时")
        synchronized(lock) { loadError?.let { throw HongguoError("红果实验的引擎加载失败：$it") } }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createBrowser(latch: CountDownLatch) {
        if (synchronized(lock) { closed || ready !== latch }) return
        try {
            val view = WebView(context)
            synchronized(lock) {
                if (closed || ready !== latch) { view.destroy(); return }
                browser = view
            }
            view.settings.apply {
                javaScriptEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                domStorageEnabled = false
                setSupportMultipleWindows(false)
            }
            view.addJavascriptInterface(Bridge(), "lumiHongguoBridge")
            view.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
                @Suppress("DEPRECATION")
                override fun shouldOverrideUrlLoading(view: WebView, url: String) = true
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse =
                    serveAsset(request)
            }
            view.loadUrl("https://$HOST/index.html")
        } catch (error: Throwable) {
            synchronized(lock) { if (ready === latch) loadError = (error.message ?: "WebView 创建失败").take(600) }
            latch.countDown()
        }
    }

    private fun serveAsset(request: WebResourceRequest): WebResourceResponse {
        val address = request.url
        val path = address.path.orEmpty().trimStart('/')
        if (address.scheme != "https" || address.host != HOST || request.method != "GET" ||
            path.contains("..")
        ) return emptyResponse()
        return try {
            when (path) {
                "index.html" -> WebResourceResponse("text/html", "UTF-8", context.assets.open("hongguo/index.html"))
                "host.js" -> WebResourceResponse("text/javascript", "UTF-8", context.assets.open("hongguo/host.js"))
                "wasm-exec.js" -> WebResourceResponse("text/javascript", "UTF-8", context.assets.open("hongguo/wasm-exec.js"))
               "hongguo.wasm" -> WebResourceResponse("application/wasm", null,
                    openWasm())
                else -> emptyResponse()
            }
        } catch (_: Exception) { emptyResponse() }
    }

   private fun emptyResponse() = WebResourceResponse("text/plain", "UTF-8", ByteArrayInputStream(ByteArray(0)))

    /** aapt2 会把 .gz 资源自动解开：APK 里的名字是 hongguo.wasm；没解开的环境退回 gz。 */
    private fun openWasm(): java.io.InputStream =
        try { context.assets.open("hongguo/hongguo.wasm") }
        catch (_: Exception) { GZIPInputStream(context.assets.open("hongguo/hongguo.wasm.gz")) }

    /** 阻塞调用 wasm 的 `call(name, argsJson)`；返回值是 SDK 给的 JSON 文本。 */
    fun call(name: String, argsJson: String): String {
        ensureLoaded()
        val id = UUID.randomUUID().toString()
        val reply = PendingReply()
        synchronized(lock) {
            check(!closed) { "红果实验的引擎已关闭" }
            pending[id] = reply
        }
        main.post {
            val view = synchronized(lock) { browser }
            if (view == null) reply.completeExceptionally(HongguoError("红果实验的引擎已关闭"))
            else view.evaluateJavascript(
                "window.__lumiHongguoCall(" + jsLiteral(id) + "," + jsLiteral(name) + "," + jsLiteral(argsJson) + ")", null)
        }
        return try {
            reply.get(120, TimeUnit.SECONDS)
        } finally {
            pending.remove(id)
        }
    }

    fun close() {
        val view = synchronized(lock) {
            closed = true
            loadError = "红果实验的引擎已关闭"
            ready?.countDown()
            ready = null
            pending.values.forEach { it.completeExceptionally(IOException("红果实验的引擎已关闭")) }
            pending.clear()
            browser.also { browser = null }
        }
        main.post { view?.let { it.stopLoading(); it.removeJavascriptInterface("lumiHongguoBridge"); it.destroy() } }
    }

    companion object {
        private const val TAG = "LumiTV-hongguo"
        private const val HOST = "lumi-hongguo.invalid"
        private const val MAX_BODY = 8 * 1024 * 1024
        private const val MAX_REQUEST = 4 * 1024 * 1024
    }
}
