/**
 * 品牌与发布渠道的单一真源（Single Source of Truth）。
 *
 * 二开约定：只改本文件的 REPO_OWNER / REPO_NAME / APP_NAME / DEFAULT_BRANCH，
 * 桌面端、移动端的自动更新与默认片源清单都会跟着变。
 * Android TV 端对应常量见 tv/app/src/main/java/app/lumi/tv/Brand.kt，两边保持一致。
 */

export const APP_NAME = 'LumiTV'

/** GitHub 仓库：自动更新检查与默认片源清单都指向这里 */
export const REPO_OWNER = 'm17y'
export const REPO_NAME = 'LumiTV'
export const REPO_SLUG = `${REPO_OWNER}/${REPO_NAME}`
export const REPO_URL = `https://github.com/${REPO_SLUG}`

/** 默认片源清单所在分支：改完 resources/play-sources.json 推到该分支即可全端生效 */
export const DEFAULT_BRANCH = 'main'

export const RELEASE_PAGE = `${REPO_URL}/releases`
export const RELEASE_PAGE_LATEST = `${RELEASE_PAGE}/latest`
export const RELEASES_API = `https://api.github.com/repos/${REPO_SLUG}/releases`

/**
 * 默认片源清单的拉取地址，按顺序尝试：
 *   1. raw.githubusercontent.com —— GitHub 直连（改完推送即时可读，无 CDN 缓存延迟）
 *   2. cdn.jsdelivr.net        —— GitHub 的 CDN 镜像，国内访问更稳
 * 两个都失败才回落到安装包内置的 resources/play-sources.json。
 */
export const SOURCE_RULES_URL = `https://raw.githubusercontent.com/${REPO_SLUG}/${DEFAULT_BRANCH}/resources/play-sources.json`
export const SOURCE_RULES_URL_FALLBACK = `https://cdn.jsdelivr.net/gh/${REPO_SLUG}@${DEFAULT_BRANCH}/resources/play-sources.json`
export const SOURCE_RULES_URLS: readonly string[] = [SOURCE_RULES_URL, SOURCE_RULES_URL_FALLBACK]

/**
 * 内置直播源清单的拉取地址，顺序与片源清单一致（GitHub 直连 → jsdelivr 镜像）。
 * 直播源比片源短命得多，必须能远程调整而不发版；两个都失败才回落到包内 resources/live-sources.json。
 */
export const LIVE_SOURCES_URL = `https://raw.githubusercontent.com/${REPO_SLUG}/${DEFAULT_BRANCH}/resources/live-sources.json`
export const LIVE_SOURCES_URL_FALLBACK = `https://cdn.jsdelivr.net/gh/${REPO_SLUG}@${DEFAULT_BRANCH}/resources/live-sources.json`
export const LIVE_SOURCES_URLS: readonly string[] = [LIVE_SOURCES_URL, LIVE_SOURCES_URL_FALLBACK]

/** 安装包文件名前缀，必须与 package.json 的 artifactName、CI 发布脚本、各端更新正则一致 */
export const ARTIFACT_PREFIX = APP_NAME
