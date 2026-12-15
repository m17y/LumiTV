package app.lumi.tv.tvbox

import app.lumi.tv.Brand
import app.lumi.tv.model.Json
import app.lumi.tv.storage.writeAtomic
import java.io.File

/**
 * Seeds the built-in live sources so a fresh install already has something to watch.
 *
 * Live lists rot far faster than the VOD sources, so the list itself is remote-controlled
 * (`resources/live-sources.json`) and every source carries several mirror URLs. Seeding is
 * deliberately conservative:
 *
 * - It runs only when the manifest version moves past the last seeded one, so a user who deletes
 *   or renames a built-in source is not overruled on every launch.
 * - A URL that was already attempted is never attempted again, which is what makes a deletion
 *   stick: the tombstone lives in the marker file, not in the source list.
 * - One dead source never aborts the rest; the first mirror that yields channels wins.
 */
internal class BuiltinLiveSources(
    private val store: LiveSourceStore,
    private val markerFile: File,
    private val bundled: () -> String,
    private val download: (String) -> String,
    private val importSource: (name: String, url: String) -> LiveSourceEntry,
    private val report: (String) -> Unit = {},
) {
    private data class Marker(val version: Int, val attempted: Set<String>)

    /** Blocking; call from an IO dispatcher. Returns the sources it managed to add. */
    fun seed(): List<LiveSourceEntry> {
        val text = manifestText() ?: return emptyList()
        val manifest = parseManifest(text) ?: return emptyList()
        val marker = readMarker()
        if (manifest.first <= marker.version) return emptyList()

        val known = store.get().sources.mapNotNull { it.url.takeIf(String::isNotBlank) }.toHashSet()
        val attempted = marker.attempted.toMutableSet()
        val added = ArrayList<LiveSourceEntry>()
        for (spec in manifest.second) {
            if (!spec.enabled) continue
            if (spec.urls.any { it in known }) continue
            if (spec.urls.all { it in attempted }) continue
            for (url in spec.urls) {
                if (url in attempted || url in known) continue
                val source = try {
                    importSource(spec.name, url)
                } catch (error: Exception) {
                    report("直播源 ${spec.key} 不可用（$url）：${error.message}")
                    attempted.add(url)
                    continue
                }
                attempted.add(url)
                added.add(source)
                break
            }
        }
        writeMarker(Marker(manifest.first, attempted))
        return added
    }

    private fun manifestText(): String? {
        // 镜像从两个变成四个，但总预算不跟着涨：从第一个地址开始算 9 秒，过了就不再试。
        // 否则一个连不上的网络会把播种拖成四个超时。
        val deadline = System.nanoTime() + 9_000_000_000L
        for (url in Brand.LIVE_SOURCES_URLS) {
            if (System.nanoTime() >= deadline) break
            try {
                val text = download(url)
                if (text.isNotBlank()) return text
            } catch (error: Exception) {
                report("直播源清单 $url 拉取失败：${error.message}")
            }
        }
        return try {
            bundled().takeIf { it.isNotBlank() }
        } catch (error: Exception) {
            report("包内直播源清单不可读：${error.message}")
            null
        }
    }

    private data class Spec(val key: String, val name: String, val enabled: Boolean, val urls: List<String>)

    /** Returns the manifest version and its sources, or null when the text carries nothing usable. */
    private fun parseManifest(text: String): Pair<Int, List<Spec>>? = try {
        val root = Json.parseObject(text.trimStart('\uFEFF').trim())
        val version = (root["version"] as? Number)?.toInt() ?: return null
        val seen = HashSet<String>()
        val specs = Json.list(root["sources"]).mapNotNull { raw ->
            val row = Json.row(raw)
            val key = Json.text(row["key"])?.trim().orEmpty()
            val name = Json.text(row["name"])?.trim().orEmpty()
            if (key.isEmpty() || name.isEmpty() || !seen.add(key)) return@mapNotNull null
            val urls = Json.list(row["urls"]).mapNotNull { Json.text(it)?.trim() }
                .filter { it.startsWith("http://", true) || it.startsWith("https://", true) }
                .distinct()
            if (urls.isEmpty()) return@mapNotNull null
            Spec(key, name, row["enabled"] as? Boolean ?: true, urls)
        }
        if (specs.isEmpty()) null else version to specs
    } catch (error: Exception) {
        report("直播源清单格式不正确：${error.message}")
        null
    }

    private fun readMarker(): Marker = try {
        if (!markerFile.isFile) {
            Marker(0, emptySet())
        } else {
            val root = Json.parseObject(markerFile.readText(Charsets.UTF_8))
            Marker(
                version = (root["version"] as? Number)?.toInt() ?: 0,
                attempted = Json.list(root["attempted"]).mapNotNull { Json.text(it) }.toSet(),
            )
        }
    } catch (_: Exception) {
        Marker(0, emptySet())
    }

    private fun writeMarker(marker: Marker) {
        try {
            val payload = Json.stringify(
                mapOf(
                    "version" to marker.version,
                    "attempted" to marker.attempted.toList().sorted(),
                ),
            )
            writeAtomic(markerFile, payload.toByteArray(Charsets.UTF_8))
        } catch (error: Exception) {
            report("直播源播种记录写入失败：${error.message}")
        }
    }
}
