package app.panda.mobile

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.w3c.dom.Element
import org.xml.sax.InputSource
import org.xml.sax.SAXException
import java.io.IOException
import java.io.StringReader
import java.net.DatagramPacket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.MulticastSocket
import java.net.NetworkInterface
import java.net.Proxy
import java.net.SocketTimeoutException
import java.util.Locale
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.xml.parsers.DocumentBuilderFactory
import javax.net.SocketFactory

internal data class CastLink(
    val address: Inet4Address,
    val prefix: Int,
    val socketFactory: SocketFactory? = null,
    val bindDatagram: ((MulticastSocket) -> Unit)? = null,
) {
    fun contains(peer: Inet4Address): Boolean {
        if (prefix !in 1..32 || peer == address || peer.isLoopbackAddress || peer.isMulticastAddress) return false
        val mask = -1 shl (32 - prefix)
        fun Inet4Address.bits() = this.address.fold(0) { bits, byte -> (bits shl 8) or (byte.toInt() and 255) }
        return (peer.bits() and mask) == (address.bits() and mask)
    }
}

internal data class DlnaDevice(
    val id: String,
    val name: String,
    val link: CastLink,
    val peer: Inet4Address,
    val control: HttpUrl,
    val transport: String,
)

internal class Dlna {
    private val defaultClient = OkHttpClient.Builder()
        .proxy(Proxy.NO_PROXY)
        .followRedirects(false)
        .retryOnConnectionFailure(false)
        .callTimeout(3, TimeUnit.SECONDS)
        .build()

    private fun client(link: CastLink): OkHttpClient = link.socketFactory?.let {
        defaultClient.newBuilder().socketFactory(it).build()
    } ?: defaultClient

    fun discover(link: CastLink): List<DlnaDevice> {
        val locations = linkedMapOf<HttpUrl, Inet4Address>()
        MulticastSocket(null).use { socket ->
            link.bindDatagram?.invoke(socket)
            socket.bind(InetSocketAddress(link.address, 0))
            socket.networkInterface = NetworkInterface.getByInetAddress(link.address) ?: return emptyList()
            socket.timeToLive = 2
            val destination = InetAddress.getByName("239.255.255.250")
            for (target in listOf("urn:schemas-upnp-org:device:MediaRenderer:1", "urn:schemas-upnp-org:service:AVTransport:1")) {
                val search = "M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: $target\r\n\r\n".toByteArray(Charsets.US_ASCII)
                socket.send(DatagramPacket(search, search.size, destination, 1900))
            }
            val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(2300)
            val bytes = ByteArray(4096)
            while (locations.size < 24) {
                val remaining = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime())
                if (remaining <= 0) break
                socket.soTimeout = remaining.toInt()
                val packet = DatagramPacket(bytes, bytes.size)
                try {
                    socket.receive(packet)
                } catch (_: SocketTimeoutException) {
                    break
                }
                val peer = packet.address as? Inet4Address ?: continue
                if (!link.contains(peer)) continue
                val location = location(String(bytes, 0, packet.length, Charsets.US_ASCII), peer) ?: continue
                locations[location] = peer
            }
        }

        val workers = Executors.newFixedThreadPool(4)
        return try {
            val tasks = locations.map { (url, peer) -> Callable { describe(link, peer, url) } }
            workers.invokeAll(tasks, 4, TimeUnit.SECONDS).mapNotNull { runCatching { it.get() }.getOrNull() }
                .distinctBy { it.id }.sortedBy { it.name }
        } finally {
            workers.shutdownNow()
        }
    }

    internal fun describe(link: CastLink, peer: Inet4Address, url: HttpUrl): DlnaDevice? {
        if (!samePeer(url, peer)) return null
        val deviceDoc = readXml(link, Request.Builder().url(url).build())
        val devices = deviceDoc.getElementsByTagNameNS("*", "device")
        for (index in 0 until devices.length) {
            val device = devices.item(index) as Element
            if (!device.childText("deviceType").startsWith("urn:schemas-upnp-org:device:MediaRenderer:")) continue
            val services = device.getElementsByTagNameNS("*", "service")
            for (serviceIndex in 0 until services.length) {
                val service = services.item(serviceIndex) as Element
                val transport = service.childText("serviceType")
                if (!transport.matches(Regex("urn:schemas-upnp-org:service:AVTransport:[1-9][0-9]*"))) continue
                val path = service.childText("controlURL").takeIf { it.isNotEmpty() } ?: continue
                val base = url.resolve(deviceDoc.childText("URLBase"))?.takeIf { samePeer(it, peer) } ?: url
                val control = base.resolve(path)?.takeIf { samePeer(it, peer) } ?: continue
                val name = device.childText("friendlyName").take(120).ifBlank { peer.hostAddress.orEmpty() }
                return DlnaDevice(control.toString(), name, link, peer, control, transport)
            }
        }
        return null
    }

    fun load(device: DlnaDevice, url: String, title: String, mime: String) {
        val metadata = """<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/"><item id="0" parentID="-1" restricted="1"><dc:title>${xml(title)}</dc:title><upnp:class>object.item.videoItem</upnp:class><res protocolInfo="http-get:*:$mime:*">${xml(url)}</res></item></DIDL-Lite>"""
        action(device, "SetAVTransportURI", "CurrentURI" to url, "CurrentURIMetaData" to metadata)
    }

    fun play(device: DlnaDevice) = action(device, "Play", "Speed" to "1")
    fun pause(device: DlnaDevice) = action(device, "Pause")
    fun stop(device: DlnaDevice) = action(device, "Stop")

    fun state(device: DlnaDevice): String {
        val response = action(device, "GetTransportInfo")
        if (response.value("CurrentTransportStatus") == "ERROR_OCCURRED") return "STOPPED"
        return response.value("CurrentTransportState")
    }

    fun seek(device: DlnaDevice, seconds: Int) {
        val target = String.format(Locale.ROOT, "%02d:%02d:%02d", seconds / 3600, seconds / 60 % 60, seconds % 60)
        action(device, "Seek", "Unit" to "REL_TIME", "Target" to target)
    }

    fun position(device: DlnaDevice): Double? {
        val body = action(device, "GetPositionInfo")
        val parts = body.value("RelTime").split(':')
        if (parts.size != 3) return null
        val hours = parts[0].toIntOrNull()?.takeIf { it >= 0 } ?: return null
        val minutes = parts[1].toIntOrNull()?.takeIf { it in 0..59 } ?: return null
        val seconds = parts[2].toDoubleOrNull()?.takeIf { it >= 0 && it < 60 } ?: return null
        return hours * 3600.0 + minutes * 60 + seconds
    }

    private fun action(device: DlnaDevice, name: String, vararg args: Pair<String, String>): Element {
        val parameters = args.joinToString("") { (key, value) -> "<$key>${xml(value)}</$key>" }
        val body = """<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:$name xmlns:u="${device.transport}"><InstanceID>0</InstanceID>$parameters</u:$name></s:Body></s:Envelope>"""
        val request = Request.Builder().url(device.control)
            .header("SOAPACTION", "\"${device.transport}#$name\"")
            .post(body.toRequestBody("text/xml; charset=utf-8".toMediaType())).build()
        val response = readXml(device.link, request)
        if (response.getElementsByTagNameNS("*", "Fault").length > 0) throw IOException("Receiver rejected $name")
        return response
    }

    private fun readXml(link: CastLink, request: Request): Element = client(link).newCall(request).execute().use { response ->
        if (!response.isSuccessful) throw IOException("Receiver returned HTTP ${response.code}")
        val body = response.peekBody(262_145)
        if (body.contentLength() > 262_144) throw IOException("Receiver XML too large")
        val text = body.string().removePrefix("\uFEFF")
        if (text.isBlank() && request.method == "POST") return@use parseXml("<response/>")
        parseXml(text)
    }

    companion object {
        internal fun location(packet: String, peer: Inet4Address): HttpUrl? {
            val lines = packet.lineSequence().iterator()
            if (!lines.hasNext() || !lines.next().matches(Regex("HTTP/1\\.[01] 200(?: .*)?\\r?"))) return null
            return lines.asSequence().firstOrNull { it.substringBefore(':').trim().equals("location", true) }
                ?.substringAfter(':')?.trim()?.toHttpUrlOrNull()?.takeIf { samePeer(it, peer) }
        }

        private fun samePeer(url: HttpUrl, peer: Inet4Address): Boolean =
            url.host == peer.hostAddress && url.username.isEmpty() && url.password.isEmpty() && url.fragment == null

        private fun Element.value(tag: String): String = getElementsByTagNameNS("*", tag).item(0)?.textContent.orEmpty().trim()

        private fun Element.childText(name: String): String {
            val nodes = childNodes
            for (index in 0 until nodes.length) {
                val node = nodes.item(index)
                if (node.localName == name) return node.textContent.trim()
            }
            return ""
        }

        private fun parseXml(text: String): Element {
            if (text.contains("<!DOCTYPE", true) || text.contains("<!ENTITY", true)) throw IOException("Invalid receiver XML")
            val builder = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }.newDocumentBuilder()
            builder.setEntityResolver { _, _ -> throw SAXException("External entities are disabled") }
            return builder.parse(InputSource(StringReader(text))).documentElement
        }

        private fun xml(value: String): String = value.replace("&", "&amp;").replace("<", "&lt;")
            .replace(">", "&gt;").replace("\"", "&quot;").replace("'", "&apos;")
    }
}
