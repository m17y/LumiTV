package app.panda.tv.tvbox

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import app.panda.tv.net.PublicNetwork
import java.io.ByteArrayInputStream
import java.net.URI
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/** Captures media requests made by a TVBox web parser, including its cookies and referer. */
internal class TvBoxSniffer(private val context: Context) {
    class Bridge(private val report: (String) -> Unit) {
        @JavascriptInterface
        fun media(url: String) { report(url) }
    }

    @SuppressLint("SetJavaScriptEnabled")
    fun sniff(page: String, headers: Map<String, String>, timeoutMs: Long = 9000): TvBoxPlayResult? {
        check(Looper.myLooper() != Looper.getMainLooper()) { "Media sniffing must run off the UI thread" }
        PublicNetwork.validatePublicUrl(page)
        if (!slots.tryAcquire(1, TimeUnit.SECONDS)) return null
        val done = CountDownLatch(1)
        val closed = AtomicBoolean(false)
        val result = AtomicReference<TvBoxPlayResult?>()
        val main = Handler(Looper.getMainLooper())
        val view = AtomicReference<WebView?>()
        fun capture(raw: String, requestHeaders: Map<String, String> = emptyMap(), mime: String? = null) {
            if (closed.get()) return
            val url = runCatching { URI(page).resolve(raw).toString() }.getOrNull() ?: return
            val format = mediaFormat(url, mime) ?: return
            if (runCatching { PublicNetwork.validatePublicUrl(url) }.isFailure) return
            val scoped = LinkedHashMap(headers)
            scoped.putAll(requestHeaders)
            if (scoped.keys.none { it.equals("referer", true) }) scoped["Referer"] = page
            CookieManager.getInstance().getCookie(url)?.takeIf { it.isNotBlank() }?.let { scoped["Cookie"] = it }
            if (result.compareAndSet(null, TvBoxPlayResult(url, scoped, format = format))) done.countDown()
        }
        main.post {
            if (!closed.get()) runCatching {
                WebView(context.applicationContext).also { browser ->
                    view.set(browser)
                    browser.settings.javaScriptEnabled = true
                    browser.settings.domStorageEnabled = true
                    browser.settings.mediaPlaybackRequiresUserGesture = false
                    browser.settings.allowFileAccess = false
                    browser.settings.allowContentAccess = false
                    headers.entries.firstOrNull { it.key.equals("user-agent", true) }?.let { browser.settings.userAgentString = it.value }
                    headers.entries.firstOrNull { it.key.equals("cookie", true) }?.value?.split(';')?.forEach { cookie ->
                        CookieManager.getInstance().setCookie(page, cookie.trim())
                    }
                    browser.addJavascriptInterface(Bridge { capture(it) }, "pandaSniff")
                    browser.setDownloadListener { url, agent, _, mime, _ -> capture(url, mapOf("User-Agent" to agent), mime) }
                    browser.webViewClient = object : WebViewClient() {
                        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                            val url = request.url.toString()
                            if (runCatching { PublicNetwork.validatePublicUrl(url) }.isFailure) return emptyResponse()
                            capture(url, request.requestHeaders)
                            return if (result.get() != null) emptyResponse() else null
                        }

                        override fun onPageFinished(view: WebView, url: String) {
                            view.evaluateJavascript("""
                                (function(){
                                  function scan(){ document.querySelectorAll('video,source').forEach(function(v){
                                    var u=v.currentSrc||v.src; if(u) pandaSniff.media(u);
                                    if(v.play) { var p=v.play(); if(p&&p.catch) p.catch(function(){}); }
                                  }); }
                                  scan(); setTimeout(scan,500); setTimeout(scan,1500);
                                })();
                            """.trimIndent(), null)
                        }
                    }
                    browser.loadUrl(page, headers)
                }
            }.onFailure { done.countDown() }
        }
        return try { done.await(timeoutMs, TimeUnit.MILLISECONDS); result.get() }
        finally {
            closed.set(true)
            main.post { view.getAndSet(null)?.let { it.stopLoading(); it.removeJavascriptInterface("pandaSniff"); it.destroy() } }
            slots.release()
        }
    }

    companion object {
        private val slots = Semaphore(2)
        private fun emptyResponse() = WebResourceResponse("text/plain", "UTF-8", ByteArrayInputStream(ByteArray(0)))

        fun mediaFormat(url: String, mime: String? = null): String? {
            val path = runCatching { URI(url).path.orEmpty().lowercase() }.getOrDefault("")
            val type = mime.orEmpty().substringBefore(';').trim().lowercase()
            if (path.endsWith(".m3u8") || type in setOf("application/vnd.apple.mpegurl", "application/x-mpegurl", "audio/mpegurl")) return "hls"
            if (path.endsWith(".mp4") || type == "video/mp4") return "mp4"
            return null
        }

        fun normalize(url: String): String = url.removePrefix("Ksvideo-").removePrefix("webview://")
    }
}
