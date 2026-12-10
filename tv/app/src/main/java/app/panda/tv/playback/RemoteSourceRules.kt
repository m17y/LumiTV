package app.panda.tv.playback

import app.panda.tv.model.Copy
import app.panda.tv.Brand
import app.panda.tv.net.PublicNetwork
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.TimeUnit

internal class DefaultSourcesUnavailable : IOException(Copy.Extra.DEFAULT_SOURCES_UNAVAILABLE)

class RemoteSourceRules(
    private val scope: CoroutineScope,
    private val cache: File,
    private val report: (String) -> Unit = {},
    private val fetch: ((String) -> String)? = null,
    private val bundled: (() -> String)? = null,
    private val overrideFile: File? = null,
    private val updated: () -> Unit = {},
) {
    private val lock = Any()
    private val network = Semaphore(1)
    private var flight: Deferred<SourceRules>? = null
    private var retryAt: Long? = null
    private var current: SourceRules? = null

    suspend fun load(): SourceRules {
        val pending = synchronized(lock) {
            if (flight == null && retryAt?.let { System.nanoTime() < it } != true) {
                flight = scope.async(Dispatchers.IO) {
                    try {
                        refresh()
                    } finally {
                        synchronized(lock) { flight = null }
                    }
                }
            }
            current?.let { return it }
            flight ?: throw DefaultSourcesUnavailable()
        }
        return pending.await()
    }

    private fun parse(text: String): SourceRules {
        require(text.toByteArray(Charsets.UTF_8).size <= MAX_BYTES) { "片源清单过大" }
        return SourceRulesLoader.validate(text)
    }

    private fun readLocal(read: () -> String): SourceRules? = try {
        parse(read())
    } catch (error: Exception) {
        report(error.message.orEmpty())
        null
    }

    private fun readFile(file: File): SourceRules? = if (!file.isFile) null else readLocal {
        file.inputStream().use { PublicNetwork.readLimited(it, file.length(), MAX_BYTES) }.toString(Charsets.UTF_8)
    }

    private suspend fun refresh(): SourceRules {
        val previous = synchronized(lock) { current }
        val shipped = bundled?.let(::readLocal)
        val override = if (previous == null) overrideFile?.let(::readFile) else null
        if (override != null) {
            if (shipped == null || override.version >= shipped.version) {
                synchronized(lock) { current = override; retryAt = Long.MAX_VALUE }
                return override
            }
            report("rules override v${override.version} is older than bundled v${shipped.version}; ignored")
        }
        val remote = try {
            val text = download()
            parse(text) to text
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            report(error.message.orEmpty())
            null
        }
        val best = listOfNotNull(remote?.first, previous, readFile(cache), shipped).maxByOrNull { it.version }
        if (remote != null && best === remote.first) persist(remote.second)
        synchronized(lock) {
            current = best
            val interval = if (remote == null) TimeUnit.SECONDS.toNanos(5) else TimeUnit.MINUTES.toNanos(15)
            retryAt = System.nanoTime() + interval
        }
        if (previous != null && previous != best) updated()
        return best ?: throw DefaultSourcesUnavailable()
    }

    private fun persist(text: String) {
        try {
            val temporary = File.createTempFile("default-sources-", ".tmp", cache.parentFile)
            try {
                FileOutputStream(temporary).use { output ->
                    output.write(text.toByteArray(Charsets.UTF_8))
                    output.fd.sync()
                }
                if (!temporary.renameTo(cache)) throw IOException("无法保存默认片源缓存")
            } finally {
                temporary.delete()
            }
        } catch (error: IOException) {
            report(error.message.orEmpty())
        }
    }

    private suspend fun download(): String {
        var lastError: Exception? = null
        for (url in Brand.SOURCE_RULES_URLS) {
            try {
                return downloadFrom(url)
            } catch (error: Exception) {
                lastError = error
                report(error.message.orEmpty())
            }
        }
        throw lastError ?: IOException("默认片源下载失败")
    }

    private suspend fun downloadFrom(url: String): String {
        val cancellation = MediaRequestCancellation()
        val request = scope.async(Dispatchers.IO) {
            network.withPermit {
                val transport = fetch
                if (transport != null) return@withPermit transport(url)
                val response = PublicNetwork.openPublic(
                    url, headers = mapOf("Accept" to "application/json"),
                    connectTimeoutMs = TIMEOUT_MS, readTimeoutMs = TIMEOUT_MS,
                    followRedirects = false, onConnection = cancellation::trackConnection,
                )
                try {
                    cancellation.trackResponse(response)
                    if (response.statusCode != 200) throw IOException("Default sources HTTP ${response.statusCode}")
                    PublicNetwork.readLimited(response.stream, response.contentLength, MAX_BYTES).toString(Charsets.UTF_8)
                } finally {
                    response.close()
                }
            }
        }
        try {
            return withTimeoutOrNull(TIMEOUT_MS.toLong()) { request.await() } ?: throw IOException("默认片源下载超时")
        } finally {
            if (!request.isCompleted) {
                request.cancel()
                scope.launch(Dispatchers.IO) { cancellation.cancel() }
            }
        }
    }

    private companion object {
        const val MAX_BYTES = 512 * 1024
        const val TIMEOUT_MS = 4_500
    }
}
