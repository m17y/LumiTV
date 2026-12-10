package app.panda.tv.playback

import java.io.File

internal fun repositorySourceRules(): SourceRules {
    val manifest = listOf("resources", "../resources", "../../resources")
        .map { File(it, "play-sources.json") }
        .first { it.isFile }
    return SourceRulesLoader.validate(manifest.readText(Charsets.UTF_8))
}
