package app.lumi.tv.net

import com.google.gson.Gson
import com.google.gson.annotations.SerializedName
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Request
import java.net.Inet4Address
import java.net.InetAddress
import java.net.UnknownHostException
import java.util.Collections
import java.util.LinkedHashMap
import java.util.concurrent.TimeUnit

/**
 * System resolver first, public DNS over HTTPS only when it fails or answers with a reserved
 * address. The desktop build has done this since src/main/playback/network.ts; the TV shell only
 * had the system lookup, so a box whose local resolver is hijacked or times out reported
 * "没有可播放的片源" for a source that played fine on a Mac.
 *
 * The system answer is kept whenever it is usable, fake IP included: on a box that deliberately
 * routes through a local proxy, that mapping is the working path.
 */
internal object PublicDns : Dns {
    /**
     * Logcat tag, forwarded to [DiagLog] so the ring buffer that the app copies out of itself is
     * named the same way. The phone shell reuses this resolver (android/app/build.gradle.kts copies
     * it in) and names itself there, so one implementation serves both and neither drifts.
     */
    var tag: String
        get() = DiagLog.tag
        set(value) { DiagLog.tag = value }
    private const val QUICK_TIMEOUT_MS = 1500L

    private val resolvers = listOf(
        "https://dns.alidns.com/resolve",
        "https://cloudflare-dns.com/dns-query",
    )

    /** Plain system DNS: this client resolves the resolver itself, so it must not use [PublicDns]. */
    private val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(QUICK_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .readTimeout(QUICK_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    private class Answer(
        @SerializedName("Status") val status: Int = -1,
        @SerializedName("Answer") val answers: List<Record>? = null,
    )

    private class Record(
        @SerializedName("type") val type: Int = 0,
        @SerializedName("TTL") val ttl: Long = 0,
        @SerializedName("data") val data: String = "",
    )

    private class CacheEntry(val addresses: List<InetAddress>, val expiresAt: Long)

    private val gson = Gson()
    private val cache = object : LinkedHashMap<String, CacheEntry>(32, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, CacheEntry>?): Boolean = size > 64
    }

    override fun lookup(hostname: String): List<InetAddress> {
        val allowFakeIp = !PublicNetwork.isIpLiteral(hostname)
        val system = try {
            Dns.SYSTEM.lookup(hostname)
        } catch (error: Exception) {
            DiagLog.w("[dns] $hostname system lookup failed: ${error.javaClass.simpleName}: ${error.message}")
            null
        }
        if (system != null && system.isNotEmpty() &&
            system.none { !PublicNetwork.isPublicAddress(it.hostAddress ?: "", allowFakeIp) }
        ) {
            return ordered(hostname, system)
        }
        if (system != null && system.isNotEmpty()) {
            DiagLog.w("[dns] $hostname system answer rejected: " + system.joinToString(",") { it.hostAddress ?: "" })
        }
        val recovered = query(hostname)
        if (recovered.isNotEmpty()) return ordered(hostname, recovered)
        if (system != null && system.isNotEmpty()) throw UnknownHostException("Non-public upstream address")
        throw UnknownHostException("Unable to resolve $hostname")
    }

    /**
     * IPv4 ahead of IPv6, order otherwise untouched.
     *
     * The resolver hands back addresses in RFC 6724 preference order, which puts IPv6 first. On
     * cellular that is the wrong guess for these sources: most of them sit behind Cloudflare, whose
     * IPv6 range is routinely blackholed by carriers — packets vanish instead of being refused, so
     * every IPv6 attempt burns the full connect timeout and the source is declared unreachable
     * while the same source plays over WiFi. OkHttp walks the list in order and falls through on
     * failure, so sorting only changes which family is tried first; nothing is dropped.
     */
    private fun ordered(hostname: String, addresses: List<InetAddress>): List<InetAddress> {
        if (addresses.size < 2) return addresses
        val v4 = addresses.filter { it is Inet4Address }
        val v6 = addresses.filterNot { it is Inet4Address }
        if (v4.isEmpty() || v6.isEmpty()) return addresses
        if (noted.size < 64 && noted.add(hostname)) {
            DiagLog.i("[dns] $hostname prefers IPv4: " + (v4 + v6).joinToString(",") { it.hostAddress ?: "" })
        }
        return v4 + v6
    }

    /** Hosts already logged, so a playlist's many connections report the ordering once. */
    private val noted: MutableSet<String> = Collections.synchronizedSet(HashSet<String>())

    /**
     * Drops every cached DoH answer.
     *
     * Called when the transport changes: an answer learned on Wi-Fi is still a public address, but
     * a connection opened on the old link is not, and the resolver that produced it may have been
     * the one that only worked on that link.
     */
    fun clearCache() {
        synchronized(cache) { cache.clear() }
        noted.clear()
    }


    /** Public addresses for [hostname] from DNS over HTTPS, or an empty list when none answered. */
    private fun query(hostname: String): List<InetAddress> {
        val host = hostname.trimEnd('.').lowercase()
        synchronized(cache) {
            val hit = cache[host]
            if (hit != null && hit.expiresAt > System.currentTimeMillis()) return hit.addresses
            cache.remove(host)
        }
        for (resolver in resolvers) {
            val entry = ask(resolver, host) ?: continue
            synchronized(cache) { cache[host] = entry }
            DiagLog.i("[dns] $host via DoH ${resolver.substringAfter("://").substringBefore('/')}: " +
                entry.addresses.joinToString(",") { it.hostAddress ?: "" })
            return entry.addresses
        }
        DiagLog.w("[dns] $host via DoH: no public answer")
        return emptyList()
    }

    private fun ask(resolver: String, host: String): CacheEntry? {
        val request = Request.Builder()
            .url("$resolver?name=$host&type=A")
            .header("Accept", "application/dns-json")
            .header("User-Agent", PublicNetwork.USER_AGENT)
            .build()
        val body = try {
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) {
                    DiagLog.w("[dns] $host DoH $resolver answered ${response.code}")
                    return null
                }
                response.body?.string().orEmpty()
            }
        } catch (error: Exception) {
            DiagLog.w("[dns] $host DoH $resolver failed: ${error.javaClass.simpleName}: ${error.message}")
            return null
        }
        if (body.length > 32768) return null
        val parsed = try {
            gson.fromJson(body, Answer::class.java)
        } catch (error: Exception) {
            DiagLog.w("[dns] $host DoH $resolver unreadable: ${error.message}")
            return null
        }
        if (parsed == null || parsed.status != 0) {
            DiagLog.w("[dns] $host DoH $resolver status=${parsed?.status}")
            return null
        }
        val records = parsed.answers.orEmpty().filter { it.type == 1 }
        if (records.isEmpty()) return null
        val addresses = records.mapNotNull { record -> publicAddressOf(record.data) }
        // An answer naming a reserved address is treated as compromised, with no private-IP
        // fallback: escaping exactly that hijack is why this lookup exists.
        if (addresses.isEmpty() || addresses.size != records.size) {
            DiagLog.w("[dns] $host DoH $resolver named non-public addresses: " +
                records.joinToString(",") { it.data })
            return null
        }
        val ttl = records.minOf { it.ttl }.coerceIn(5L, 60L)
        return CacheEntry(addresses, System.currentTimeMillis() + ttl * 1000)
    }

    private fun publicAddressOf(raw: String): InetAddress? {
        val address = try {
            InetAddress.getByName(raw)
        } catch (error: Exception) {
            return null
        }
        return address.takeIf { PublicNetwork.isPublicAddress(it.hostAddress ?: "", allowFakeIp = false) }
    }
}
