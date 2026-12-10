package app.panda.tv.tvbox

import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL

internal class TvBoxPhoneFixture(uri: String) {
    private val origin = uri.substringBefore('#').trimEnd('/')
    val token = uri.substringAfter("#pair=", "").substringBefore('&')

    fun get(path: String) = request(path).also { check(it.first == 200) }.second
    fun post(path: String, json: String) = request(path, json).also { check(it.first == 200) }.second

    fun request(path: String, json: String? = null, token: String? = this.token): Pair<Int, String> {
        val conn = (URL(origin + path).openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
            connectTimeout = 2000
            readTimeout = 2000
            setRequestProperty("Connection", "close")
            if (token != null) setRequestProperty("X-Panda-Pairing", token)
            if (json != null) {
                requestMethod = "POST"
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
        }
        try {
            if (json != null) conn.outputStream.use { it.write(json.toByteArray(Charsets.UTF_8)) }
            val status = conn.responseCode
            val stream = if (status < 400) conn.inputStream else conn.errorStream
            return status to stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
        } finally {
            conn.disconnect()
        }
    }
}
