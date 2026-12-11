package app.lumi.tv.net

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import kotlin.concurrent.thread

/**
 * Whether IPv6 is worth trying before IPv4 on this network.
 *
 * RFC 6724 puts IPv6 first, and on a working network that is right: it is one round trip cheaper
 * than falling through to IPv4. On Chinese cellular it is often wrong in a way the resolver cannot
 * see — the carrier blackholes the IPv6 range of these sources (mostly Cloudflare's
 * `2606:4700::/32`), so packets vanish instead of being refused and every IPv6 attempt burns the
 * whole connect timeout. The first address then eats the request budget, the source is declared
 * unreachable, and the app reports that nothing can be played.
 *
 * So the guess is measured instead of assumed: once per network, [prefersIpv6] proves that IPv6
 * actually leaves the device by opening a TCP connection to Cloudflare's IPv6 resolver — the very
 * range that goes dark on cellular. Reachable keeps IPv6 first; unreachable prefers IPv4 while
 * still falling back to IPv6, because the sort only reorders addresses and never drops one.
 */
internal object AddressFamily {
    /** Cloudflare's public resolver: the same range the blackholed sources sit behind. */
    private const val PROBE_HOST = "2606:4700:4700::1111"
    private const val PROBE_PORT = 443

    /** Long enough to cross the Pacific, short enough that one request still has budget left. */
    private const val PROBE_TIMEOUT_MS = 1_200

    @Volatile
    private var measured: Boolean? = null

    /** Test seam: answers [prefersIpv6] without touching the network, `null` restores measuring. */
    @Volatile
    var forced: Boolean? = null

    /** True when IPv6 answers, false when it is missing or blackholed. Measured at most once. */
    fun prefersIpv6(): Boolean {
        forced?.let { return it }
        measured?.let { return it }
        return synchronized(this) {
            measured ?: measure().also { value ->
                measured = value
                DiagLog.i(
                    "[net] IPv6 " + (if (value) "reachable, trying IPv6 first" else "unreachable, trying IPv4 first"),
                )
            }
        }
    }

    /** Forgets the measurement; the next question measures again. Called when the link changes. */
    fun invalidate() {
        synchronized(this) { measured = null }
    }

    /**
     * Measures off the main thread so a cold start never waits on the probe.
     *
     * Call from the process entry point: the answer must already exist by the time the first
     * catalogue request resolves a host, or that request pays the probe timeout itself.
     */
    fun warm(context: Context) {
        if (forced != null) return
        measureInBackground()
        // An interface change (Wi-Fi to cellular) moves the answer: measure again, off the thread
        // that asked, so the first request on the new link never pays the probe timeout.
        runCatching { IpChange.watch(context) { invalidate(); measureInBackground() } }
    }

    private fun measureInBackground() {
        thread(name = "lumi-ipv6-probe", isDaemon = true) { runCatching { prefersIpv6() } }
    }

    private fun measure(): Boolean = hasRoutableIpv6() && connectsOverIpv6()

    /**
     * A global IPv6 address means the stack is configured; it does not mean packets survive the
     * carrier, which is why [connectsOverIpv6] follows. Skipping the probe when no address exists
     * keeps Wi-Fi networks without IPv6 from paying for a doomed connection.
     */
    private fun hasRoutableIpv6(): Boolean = runCatching {
        java.net.NetworkInterface.getNetworkInterfaces().asSequence()
            .filter { it.isUp && !it.isLoopback }
            .flatMap { it.inetAddresses.asSequence() }
            .filterIsInstance<Inet6Address>()
            .any { address ->
                !address.isLoopbackAddress && !address.isLinkLocalAddress &&
                    !address.isMulticastAddress && !isUniqueLocal(address.address)
            }
    }.getOrDefault(false)

    /** `fc00::/7` is private and never routed; seeing only those means IPv6 cannot reach out. */
    private fun isUniqueLocal(bytes: ByteArray): Boolean =
        bytes.size >= 2 && (bytes[0].toInt() and 0xFE) == 0xFC

    private fun connectsOverIpv6(): Boolean = runCatching {
        val target = InetAddress.getByName(PROBE_HOST)
        Socket().use { socket -> socket.connect(InetSocketAddress(target, PROBE_PORT), PROBE_TIMEOUT_MS) }
        true
    }.getOrDefault(false)
}

/** Reports link changes so a measurement made on Wi-Fi is not reused on cellular. */
private object IpChange {
    private var registered = false

    fun watch(context: Context, onChange: () -> Unit) {
        if (registered) return
        val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = onChange()
            override fun onLost(network: Network) = onChange()
        }
        registered = runCatching {
            if (Build.VERSION.SDK_INT >= 24) {
                manager.registerDefaultNetworkCallback(callback)
            } else {
                // API 22-23: a default-network callback does not exist yet, and a request must name
                // at least one transport, so listen to every transport the client runs on.
                val request = NetworkRequest.Builder()
                    .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                    .addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
                    .addTransportType(NetworkCapabilities.TRANSPORT_ETHERNET)
                    .build()
                manager.registerNetworkCallback(request, callback)
            }
        }.isSuccess
    }
}

/** The resolved address order for one host, given whether IPv6 answered the startup probe. */
internal fun orderAddresses(
    addresses: List<InetAddress>,
    preferIpv6: Boolean,
    onReorder: (List<InetAddress>) -> Unit = {},
): List<InetAddress> {
    if (addresses.size < 2) return addresses
    // Split the original list, never a filtered copy: reordering must not drop an address.
    val v4 = addresses.filter { it is Inet4Address }
    val v6 = addresses.filterNot { it is Inet4Address }
    if (v4.isEmpty() || v6.isEmpty()) return addresses
    val ordered = if (preferIpv6) v6 + v4 else v4 + v6
    if (ordered != addresses) onReorder(ordered)
    return ordered
}
