package app.lumi.tv

/**
 * 品牌与发布渠道的单一真源（TV / 手机原生端）。
 *
 * 与桌面/移动端的 src/shared/brand.ts 保持一一对应，改一处要同步改另一处。
 * 二开时只需要改本对象里的 OWNER / REPO / APP_NAME / BRANCH。
 */
object Brand {
    const val APP_NAME = "LumiTV"

    /** GitHub 仓库：自动更新检查与默认片源清单都指向这里 */
    const val OWNER = "m17y"
    const val REPO = "LumiTV"
    const val SLUG = "$OWNER/$REPO"
    const val REPOSITORY = "https://github.com/$SLUG"

    /** 默认片源清单所在分支 */
    const val BRANCH = "main"

    const val RELEASES = "https://api.github.com/repos/$SLUG/releases"
    const val RELEASE_PAGE = "$REPOSITORY/releases"

    /**
     * 清单的所有镜像，与桌面端 src/shared/brand.ts 一一对应。
     * 这几个地址是**同时**要的（见 RemoteSourceRules.download），不是按顺序试：
     *   1. raw.githubusercontent.com —— GitHub 直连
     *   2. / 3. cdn / fastly.jsdelivr.net —— 同一份内容的两个 CDN 边缘，按运营商不同各有死活
     *   4. gh-proxy.com —— 与自动更新用的是同一个镜像，蜂窝网络上最稳的一个
     * 全部失败才回落到安装包内置的 resources/play-sources.json。
     */
    private fun manifestMirrors(path: String): List<String> {
        val raw = "https://raw.githubusercontent.com/$SLUG/$BRANCH/$path"
        return listOf(
            raw,
            "https://cdn.jsdelivr.net/gh/$SLUG@$BRANCH/$path",
            "https://fastly.jsdelivr.net/gh/$SLUG@$BRANCH/$path",
            "https://gh-proxy.com/$raw",
        )
    }

    val SOURCE_RULES_URLS = manifestMirrors("resources/play-sources.json")
    val SOURCE_RULES_URL = SOURCE_RULES_URLS[0]
    val SOURCE_RULES_URL_FALLBACK = SOURCE_RULES_URLS[1]

    /**
     * 内置直播源清单的镜像与片源清单一致。
     * 直播源比片源短命得多，必须能远程调整而不发版；全部失败才回落到包内 resources/live-sources.json。
     */
    val LIVE_SOURCES_URLS = manifestMirrors("resources/live-sources.json")
    val LIVE_SOURCES_URL = LIVE_SOURCES_URLS[0]
    val LIVE_SOURCES_URL_FALLBACK = LIVE_SOURCES_URLS[1]

    /** 安装包文件名前缀，必须与桌面端 ARTIFACT_PREFIX、CI 发布脚本一致 */
    const val ARTIFACT_PREFIX = APP_NAME
}
