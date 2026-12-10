package app.panda.tv.tvbox

import app.panda.tv.model.Json
import okio.ByteString.Companion.decodeBase64
import java.net.URI
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Parses TVBox repository formats:
 * - Single-repo configs (e.g. wex.json, facat.json)
 * - Multi-repo configs (`urls` / `storeHouse`)
 * - Commented JSON (`//` and block comments) and trailing commas
 * - Base64-encoded (`**` prefix or image-polyglot + `**`)
 * - TVBox AES-128-CBC hex-encoded (`2423...2324`) configs
 */
object TvBoxConfigParser {

    fun parse(rawBytes: ByteArray, baseUrl: String): ParsedTvBoxPayload {
        val jsonText = decodePayloadText(rawBytes)
        if (baseUrl.isNotBlank()) TvBoxVodImport.cmsSite(jsonText, baseUrl)?.let { site ->
            return ParsedTvBoxPayload.SingleConfig(TvBoxConfig(sourceUrl = baseUrl, sites = listOf(site), vodOnly = true))
        }
        return parseJsonText(jsonText, baseUrl)
    }

    fun parseJsonText(rawText: String, baseUrl: String): ParsedTvBoxPayload {
        val cleaned = sanitizeTvBoxJson(rawText)
        val root = Json.parseObject(cleaned)

        // Multi-repo format: {"urls": [{"url": "...", "name": "..."}]} or {"storeHouse": [...]}
        val rawUrls = Json.list(root["urls"]) + Json.list(root["storeHouse"])
        if (rawUrls.isNotEmpty() && Json.list(root["sites"]).isEmpty()) {
            val routes = ArrayList<TvBoxSubRoute>(rawUrls.size)
            val seenUrls = HashSet<String>()
            for (entry in rawUrls) {
                val row = Json.row(entry)
                val rawUrl = (row["url"] ?: row["sourceUrl"]) as? String ?: continue
                val resolved = resolveUrl(baseUrl, rawUrl.trim())
                if (resolved.isBlank()) continue
                val name = ((row["name"] ?: row["sourceName"]) as? String)?.trim().takeUnless { it.isNullOrEmpty() }
                    ?: guessNameFromUrl(resolved)
                if (seenUrls.add(canonicalTvBoxUrl(resolved))) routes.add(TvBoxSubRoute(name = name, url = resolved))
            }
            if (routes.isNotEmpty()) return ParsedTvBoxPayload.MultiRepo(routes)
        }

        val (spiderUrl, spiderMd5) = splitSpider(Json.text(root["spider"]).orEmpty(), baseUrl)
        val wallpaper = resolveUrl(baseUrl, Json.text(root["wallpaper"]).orEmpty())
        val logo = resolveUrl(baseUrl, Json.text(root["logo"]).orEmpty())
        val danmaku = Json.text(root["danmaku"]).orEmpty()
        val lives = parseLives(root["lives"], baseUrl)

        val sites = ArrayList<TvBoxSite>()
        for (entry in Json.list(root["sites"])) {
            val row = Json.row(entry)
            val api = Json.text(row["api"])?.trim().orEmpty()
            if (api.isEmpty()) continue
            val type = row["type"]?.toString()?.toIntOrNull() ?: 3
            val key = Json.text(row["key"]) ?: if (type == 0 || type == 1 || type == 4) api else continue
            val name = Json.text(row["name"]).orEmpty()
            val searchable = row["searchable"] !in listOf(0, 0L, 0.0, "0", false)
            val quickSearch = (row["quickSearch"] as? Number)?.toInt()?.let { it != 0 } ?: searchable
            val filterable = (row["filterable"] as? Number)?.toInt()?.let { it != 0 } ?: false
            val playerType = (row["playerType"] as? Number)?.toInt() ?: 0
            val ext = encodeExt(row["ext"], baseUrl)
            val jar = splitSpider(Json.text(row["jar"]).orEmpty(), baseUrl).let { (u, md5) ->
                if (md5.isNotEmpty()) "$u;md5;$md5" else u
            }
            val headers = parseHeaderMap(row["header"] ?: row["headers"])
            sites.add(
                TvBoxSite(
                    key = key,
                    name = name.ifEmpty { key },
                    type = type,
                    api = if (type == 0 || type == 1 || type == 4 || (type == 3 && !api.startsWith("csp_"))) resolveUrl(baseUrl, api) else api,
                    searchable = searchable,
                    quickSearch = quickSearch,
                    filterable = filterable,
                    ext = ext,
                    jar = jar,
                    playerType = playerType,
                    headers = headers,
                )
            )
        }

        val parses = ArrayList<TvBoxParse>()
        for (entry in Json.list(root["parses"])) {
            val row = Json.row(entry)
            val url = Json.text(row["url"])?.trim().orEmpty()
            if (url.isEmpty()) continue
            val name = Json.text(row["name"])?.trim().orEmpty().ifEmpty { "解析" }
            val type = (row["type"] as? Number)?.toInt() ?: 0
            val extRow = Json.row(row["ext"])
            val headers = parseHeaderMap(extRow["header"] ?: row["header"])
            parses.add(TvBoxParse(name, type, if (type == 0 || type == 1) resolveUrl(baseUrl, url) else url, headers, extRow))
        }

        val hostHeaders = ArrayList<TvBoxHostHeader>()
        for (entry in Json.list(root["headers"])) {
            val row = Json.row(entry)
            val host = Json.text(row["host"])?.trim().orEmpty()
            val map = parseHeaderMap(row["header"])
            if (host.isNotEmpty() && map.isNotEmpty()) {
                hostHeaders.add(TvBoxHostHeader(host, map))
            }
        }

        if (sites.isEmpty() && lives.isNotEmpty() && root["sites"] == null) {
            return ParsedTvBoxPayload.LiveOnly(lives)
        }

        return ParsedTvBoxPayload.SingleConfig(
            TvBoxConfig(
                sourceUrl = baseUrl,
                spider = spiderUrl,
                spiderMd5 = spiderMd5,
                wallpaper = wallpaper,
                logo = logo,
                danmaku = danmaku,
                sites = sites,
                parses = parses,
                hostHeaders = hostHeaders,
                lives = lives,
                flags = Json.list(root["flags"]).mapNotNull { Json.text(it) },
            )
        )
    }

    fun decodePayloadText(rawBytes: ByteArray): String {
        val rawStr = rawBytes.toString(Charsets.UTF_8).trimStart('\uFEFF').trim()
        if (rawStr.startsWith("{") || rawStr.startsWith("[") || rawStr.startsWith("//") || rawStr.startsWith("/*")) {
            return rawStr
        }

        // Standard TVBox Base64 marker "**" (either at start or appended after image bytes).
        val markerIdx = rawStr.indexOf("**")
        if (markerIdx >= 0) {
            val b64 = rawStr.substring(markerIdx + 2).replace(Regex("\\s+"), "")
            val decoded = b64.decodeBase64()?.utf8()
            if (!decoded.isNullOrBlank() && (decoded.trimStart().startsWith("{") || decoded.trimStart().startsWith("//"))) {
                return decoded
            }
        }

        // TVBox AES-128-CBC hex format: "2423<keyHex>2324<cipherHex><ivHex(26 chars)>"
        if (rawStr.startsWith("2423") && rawStr.contains("2324")) {
            decryptTvBoxHex(rawStr)?.let { return it }
        }

        // Plain Base64 fallback
        val directB64 = rawStr.replace(Regex("\\s+"), "").decodeBase64()?.utf8()
        if (!directB64.isNullOrBlank() && directB64.trimStart().startsWith("{")) {
            return directB64
        }

        return rawStr
    }

    fun decryptTvBoxHex(hex: String): String? {
        return try {
            val clean = hex.replace(Regex("\\s+"), "")
            val sep = clean.indexOf("2324")
            if (!clean.startsWith("2423") || sep <= 4 || clean.length < sep + 4 + 26) return null
            val keyRaw = hexToBytes(clean.substring(4, sep)).toString(Charsets.UTF_8)
            val keyBytes = keyRaw.padEnd(16, '0').substring(0, 16).toByteArray(Charsets.UTF_8)
            val ivHex = clean.substring(clean.length - 26)
            val ivRaw = hexToBytes(ivHex).toString(Charsets.UTF_8)
            val ivBytes = ivRaw.padEnd(16, '0').substring(0, 16).toByteArray(Charsets.UTF_8)
            val cipherBytes = hexToBytes(clean.substring(sep + 4, clean.length - 26))
            val cipher = Cipher.getInstance("AES/CBC/PKCS5Padding")
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(keyBytes, "AES"), IvParameterSpec(ivBytes))
            cipher.doFinal(cipherBytes).toString(Charsets.UTF_8)
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Strips `//` and `/* */` comments outside JSON string literals and removes trailing commas
     * so real-world TVBox JSON5-like configs parse cleanly with our strict Json parser.
     */
    fun sanitizeTvBoxJson(input: String): String {
        val clean = input.trimStart('\uFEFF')
        val noComments = StringBuilder(clean.length)
        var i = 0
        var inString = false
        var escaped = false
        while (i < clean.length) {
            val c = clean[i]
            if (inString) {
                noComments.append(c)
                if (escaped) {
                    escaped = false
                } else if (c == '\\') {
                    escaped = true
                } else if (c == '"') {
                    inString = false
                }
                i++
                continue
            }
            if (c == '"') {
                inString = true
                noComments.append(c)
                i++
            } else if (c == '/' && i + 1 < clean.length && clean[i + 1] == '/') {
                i += 2
                while (i < clean.length && clean[i] != '\n' && clean[i] != '\r') i++
            } else if (c == '/' && i + 1 < clean.length && clean[i + 1] == '*') {
                i += 2
                while (i + 1 < clean.length && !(clean[i] == '*' && clean[i + 1] == '/')) i++
                i += 2
            } else {
                noComments.append(c)
                i++
            }
        }

        // Remove trailing commas before `}` or `]` outside strings.
        val src = noComments.toString()
        val out = StringBuilder(src.length)
        i = 0
        inString = false
        escaped = false
        while (i < src.length) {
            val c = src[i]
            if (inString) {
                out.append(c)
                if (escaped) escaped = false
                else if (c == '\\') escaped = true
                else if (c == '"') inString = false
                i++
                continue
            }
            if (c == '"') {
                inString = true
                out.append(c)
                i++
            } else if (c == ',') {
                var j = i + 1
                while (j < src.length && src[j].isWhitespace()) j++
                if (j < src.length && (src[j] == '}' || src[j] == ']')) {
                    i++ // skip trailing comma
                } else {
                    out.append(c)
                    i++
                }
            } else {
                out.append(c)
                i++
            }
        }
        return out.toString().trim()
    }

    fun splitSpider(raw: String, baseUrl: String): Pair<String, String> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return "" to ""
        val parts = trimmed.split(";md5;", ignoreCase = true)
        val urlPart = resolveUrl(baseUrl, parts[0].trim())
        val md5Part = parts.getOrNull(1)?.trim()?.lowercase().orEmpty()
        return urlPart to md5Part
    }

    fun resolveUrl(baseUrl: String, target: String): String {
        val t = target.trim()
        if (t.isEmpty()) return ""
        if (t.startsWith("http://", ignoreCase = true) || t.startsWith("https://", ignoreCase = true)) return t
        if (t.startsWith("//")) return "https:$t"
        if (baseUrl.isBlank()) return t
        return try {
            URI(baseUrl).resolve(t).toString()
        } catch (_: Exception) {
            t
        }
    }

    fun guessNameFromUrl(url: String): String {
        return try {
            val uri = URI(url)
            val seg = uri.path?.split('/')?.lastOrNull { it.isNotBlank() }?.substringBeforeLast('.')
            if (!seg.isNullOrBlank()) "$seg (${uri.host ?: ""})".trim()
            else uri.host ?: "自定义线路"
        } catch (_: Exception) {
            "自定义线路"
        }
    }

    /**
     * TVBox `lives` supports two shapes:
     * - modern: `{"name":"电视直播","type":"m3u","url":"https://...","ua":"...","header":{...}}`
     * - legacy: `{"group":"央视频道","channels":[{"name":"CCTV1","urls":["http://..."]}]}`
     * Both are normalized into [TvBoxLiveSpec] so the live importer can fetch or expand them.
     */
    fun parseLives(raw: Any?, baseUrl: String): List<TvBoxLiveSpec> {
        val out = ArrayList<TvBoxLiveSpec>()
        if (raw is String) {
            val value = raw.trim()
            if (value.isNotEmpty()) {
                out.add(TvBoxLiveSpec(name = "", url = resolveLiveUrl(baseUrl, value)))
            }
            return out
        }
        for (entry in Json.list(raw)) {
            val row = Json.row(entry)
            val name = Json.text(row["name"]).orEmpty()
            val groupName = Json.text(row["group"]).orEmpty()
            val channels = Json.list(row["channels"])
            if (channels.isNotEmpty()) {
                val seeds = ArrayList<TvBoxLiveSeed>()
                for (channelEntry in channels) {
                    val channel = Json.row(channelEntry)
                    val channelName = Json.text(channel["name"]) ?: continue
                    val urls = Json.list(channel["urls"]).mapNotNull { Json.text(it)?.let { resolveLiveUrl(baseUrl, it) } }
                        .ifEmpty { listOfNotNull(Json.text(channel["url"])?.let { resolveLiveUrl(baseUrl, it) }) }
                    if (urls.isEmpty()) continue
                    seeds.add(
                        TvBoxLiveSeed(
                            name = channelName,
                            group = Json.text(channel["group"]) ?: groupName,
                            urls = urls,
                            logo = Json.text(channel["logo"]).orEmpty(),
                        )
                    )
                }
                if (seeds.isNotEmpty()) {
                    out.add(TvBoxLiveSpec(name = name.ifBlank { groupName }, inlineChannels = seeds))
                }
                continue
            }

            val url = Json.text(row["url"]) ?: Json.text(row["urls"]) ?: Json.text(row["sourceUrl"]).orEmpty()
            val inline = Json.list(row["urls"]).mapNotNull { Json.text(it)?.let { resolveLiveUrl(baseUrl, it) } }
            if (url.isBlank() && inline.isEmpty()) continue
            out.add(
                TvBoxLiveSpec(
                    name = name.ifBlank { groupName },
                    type = Json.text(row["type"]).orEmpty(),
                    url = if (url.isNotBlank()) resolveLiveUrl(baseUrl, url) else "",
                    userAgent = Json.text(row["ua"]) ?: Json.text(row["userAgent"]).orEmpty(),
                    headers = parseLiveHeaderMap(row["header"] ?: row["headers"]),
                    epg = Json.text(row["epg"]).orEmpty(),
                    logo = resolveUrl(baseUrl, Json.text(row["logo"]).orEmpty()),
                    inlineChannels = if (inline.isNotEmpty()) listOf(TvBoxLiveSeed(name = name.ifBlank { groupName }, urls = inline)) else emptyList(),
                )
            )
        }
        return out
    }

    private fun resolveLiveUrl(baseUrl: String, url: String): String {
        val trimmed = url.trim()
        if (trimmed.startsWith("proxy://", ignoreCase = true)) return trimmed
        return resolveUrl(baseUrl, trimmed)
    }

    private fun parseLiveHeaderMap(raw: Any?): Map<String, String> {
        when (raw) {
            null -> return emptyMap()
            is Map<*, *> -> return parseHeaderMap(raw)
            is String -> {
                val out = LinkedHashMap<String, String>()
                val text = raw.trim()
                if (text.isEmpty()) return out
                val separators = if (text.contains('&')) '&' else '#'
                for (part in text.split(separators)) {
                    val at = part.indexOf('@')
                    val colon = part.indexOf(':')
                    when {
                        at > 0 -> out[part.substring(0, at).trim()] = part.substring(at + 1).trim()
                        colon > 0 -> out[part.substring(0, colon).trim()] = part.substring(colon + 1).trim()
                    }
                }
                return out
            }
            else -> return emptyMap()
        }
    }

    private fun encodeExt(raw: Any?, baseUrl: String): String {
        return when (raw) {
            null -> ""
            is String -> {
                val trimmed = raw.trim()
                if (trimmed.startsWith("./") || trimmed.startsWith("../")) resolveUrl(baseUrl, trimmed)
                else trimmed
            }
            is Map<*, *>, is List<*> -> Json.stringify(raw)
            else -> raw.toString()
        }
    }

    private fun parseHeaderMap(raw: Any?): Map<String, String> {
        val map = raw as? Map<*, *> ?: return emptyMap()
        val out = LinkedHashMap<String, String>(map.size)
        for ((k, v) in map) {
            val key = k?.toString()?.trim().orEmpty()
            val value = v?.toString()?.trim().orEmpty()
            if (key.isNotEmpty() && value.isNotEmpty()) out[key] = value
        }
        return out
    }

    private fun hexToBytes(hex: String): ByteArray {
        val len = hex.length / 2
        val out = ByteArray(len)
        for (i in 0 until len) {
            out[i] = hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
        return out
    }
}
