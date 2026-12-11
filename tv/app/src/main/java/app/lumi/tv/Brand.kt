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
     * 默认片源清单拉取地址，按顺序尝试：
     *   1. raw.githubusercontent.com —— GitHub 直连
     *   2. cdn.jsdelivr.net        —— GitHub 的 CDN 镜像
     * 都失败才回落到安装包内置的 resources/play-sources.json。
     */
    const val SOURCE_RULES_URL = "https://raw.githubusercontent.com/$SLUG/$BRANCH/resources/play-sources.json"
    const val SOURCE_RULES_URL_FALLBACK = "https://cdn.jsdelivr.net/gh/$SLUG@$BRANCH/resources/play-sources.json"
    val SOURCE_RULES_URLS = listOf(SOURCE_RULES_URL, SOURCE_RULES_URL_FALLBACK)

    /**
     * 内置直播源清单拉取地址，顺序与片源清单一致（GitHub 直连 → jsdelivr 镜像）。
     * 直播源比片源短命得多，必须能远程调整而不发版；都失败才回落到包内 resources/live-sources.json。
     */
    const val LIVE_SOURCES_URL = "https://raw.githubusercontent.com/$SLUG/$BRANCH/resources/live-sources.json"
    const val LIVE_SOURCES_URL_FALLBACK = "https://cdn.jsdelivr.net/gh/$SLUG@$BRANCH/resources/live-sources.json"
    val LIVE_SOURCES_URLS = listOf(LIVE_SOURCES_URL, LIVE_SOURCES_URL_FALLBACK)

    /** 安装包文件名前缀，必须与桌面端 ARTIFACT_PREFIX、CI 发布脚本一致 */
    const val ARTIFACT_PREFIX = APP_NAME
}
