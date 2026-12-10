package app.lumi.tv.playback

import app.lumi.tv.net.PublicResponse

/** The metadata and first-byte reads used by source admission; production uses PublicNetwork. */
interface MediaFetcher {
    suspend fun text(url: String, headers: Map<String, String> = emptyMap()): Pair<String, String>
    suspend fun open(url: String, headers: Map<String, String> = emptyMap()): PublicResponse
}
