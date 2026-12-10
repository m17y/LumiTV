package app.panda.tv.tvbox

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.util.Locale

internal fun canonicalTvBoxUrl(raw: String): String =
    raw.trim().toHttpUrlOrNull()?.toString()?.substringBefore('#') ?: raw.trim()

private fun Map<String, String>.headerIdentity(): Map<String, String> = mapKeys { it.key.lowercase(Locale.ROOT) }

private data class TvBoxSiteIdentity(
    val site: TvBoxSite,
    val jar: SpiderJarSpec?,
    val approval: SpiderJarTrust.Approval?,
    val parserJar: SpiderJarSpec?,
    val parserApproval: SpiderJarTrust.Approval?,
    val parsers: List<TvBoxParse>,
    val hostHeaders: List<TvBoxHostHeader>,
    val flags: List<String>,
)

/** The first enabled route owns an equivalent site. Saved routes and their approvals are independent. */
internal fun uniqueTvBoxSites(
    configs: List<TvBoxConfig>,
    approval: (String, SpiderJarSpec) -> SpiderJarTrust.Approval?,
): List<TvBoxConfig> {
    if (configs.isEmpty()) return configs
    val seen = HashSet<TvBoxSiteIdentity>()
    return configs.mapNotNull { config ->
        val sites = config.sites.filter { site ->
            if (!site.searchable || site.type !in setOf(0, 1, 3, 4)) return@filter true
            val jar = config.jarFor(site)
            val approved = jar?.let { approval(config.pluginScope, it) }
            if (site.type == 3 && approved == null) return@filter true
            val parserJar = config.parserJar().takeIf { config.parses.any { it.type in setOf(2, 3) } }
            val api = when (site.type) {
                0, 1 -> canonicalTvBoxUrl(runCatching { TvBoxVodImport.endpoint(site.api) }.getOrDefault(site.api))
                4 -> canonicalTvBoxUrl(site.api)
                else -> site.api.removePrefix("csp_").trim()
            }
            seen.add(TvBoxSiteIdentity(
                site.copy(key = "", name = "", api = api, jar = "", headers = site.headers.headerIdentity()),
                jar?.copy(url = canonicalTvBoxUrl(jar.url)), approved,
                parserJar?.copy(url = canonicalTvBoxUrl(parserJar.url)), parserJar?.let { approval(config.pluginScope, it) },
                config.parses.map { it.copy(headers = it.headers.headerIdentity()) },
                config.hostHeaders.map { it.copy(headers = it.headers.headerIdentity()) },
                config.flags,
            ))
        }
        config.copy(sites = sites).takeIf { sites.isNotEmpty() }
    }
}
