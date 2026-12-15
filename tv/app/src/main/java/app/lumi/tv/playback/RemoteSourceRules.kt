package app.lumi.tv.playback

import app.lumi.tv.model.Copy
import app.lumi.tv.Brand
import app.lumi.tv.net.PublicNetwork
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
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

    /**
     * 同时向所有镜像要清单，谁先回来用谁。
     *
     * 顺序试的代价在慢网络上太大：一个镜像超时就是白白等满 4.5 秒，而且慢的那个失败
     * 并不代表快的那个也失败。并发只留第一份答案，其余立刻取消。
     */
    private suspend fun download(): String = coroutineScope {
        val answers = Channel<Result<String>>(Brand.SOURCE_RULES_URLS.size)
        val jobs = Brand.SOURCE_RULES_URLS.map { url ->
            launch(Dispatchers.IO) { answers.send(runCatching { downloadFrom(url) }) }
        }
        var winner: String? = null
        var lastError: Throwable? = null
        var remaining = Brand.SOURCE_RULES_URLS.size
        while (remaining > 0 && winner == null) {
            remaining -= 1
            answers.receive()
                .onSuccess { winner = it }
                .onFailure { lastError = it; report(it.message.orEmpty()) }
        }
        jobs.forEach { it.cancel() }
        // 不 close：取消中的子协程可能正好在 send，关掉通道会让它抛 ClosedSendChannelException，
        // 反而把一次成功的下载变成失败。通道是局部的，随函数一起回收。
        val text = winner
        if (text != null) return@coroutineScope text
        throw lastError as? Exception ?: IOException("默认片源下载失败")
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
