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
 * 清单的所有镜像。这几个地址是**同时**要的（见 shared/first-answer.ts），不是按顺序试：
 * 顺序试在移动网络上一个超时就是白白等满 4.5 秒，而慢的那个失败并不代表快的也失败。
 *   1. raw.githubusercontent.com —— GitHub 直连（推送即时可读，无 CDN 缓存延迟）
 *   2. / 3. cdn / fastly.jsdelivr.net —— 同一份内容的两个 CDN 边缘，按运营商不同各有死活
 *   4. gh-proxy.com —— 与自动更新用的是同一个镜像，国内蜂窝网络上最稳的一个
 * 全部失败才回落到安装包内置的 resources/play-sources.json。
 */
function manifestMirrors(path: string): readonly string[] {
  const raw = `https://raw.githubusercontent.com/${REPO_SLUG}/${DEFAULT_BRANCH}/${path}`
  return [
    raw,
    `https://cdn.jsdelivr.net/gh/${REPO_SLUG}@${DEFAULT_BRANCH}/${path}`,
    `https://fastly.jsdelivr.net/gh/${REPO_SLUG}@${DEFAULT_BRANCH}/${path}`,
    `https://gh-proxy.com/${raw}`,
  ]
}

export const SOURCE_RULES_URLS: readonly string[] = manifestMirrors('resources/play-sources.json')
export const SOURCE_RULES_URL = SOURCE_RULES_URLS[0]!
export const SOURCE_RULES_URL_FALLBACK = SOURCE_RULES_URLS[1]!

/**
 * 内置直播源清单的镜像与片源清单一致。
 * 直播源比片源短命得多，必须能远程调整而不发版；全部失败才回落到包内 resources/live-sources.json。
 */
export const LIVE_SOURCES_URLS: readonly string[] = manifestMirrors('resources/live-sources.json')
export const LIVE_SOURCES_URL = LIVE_SOURCES_URLS[0]!
export const LIVE_SOURCES_URL_FALLBACK = LIVE_SOURCES_URLS[1]!

/** 安装包文件名前缀，必须与 package.json 的 artifactName、CI 发布脚本、各端更新正则一致 */
export const ARTIFACT_PREFIX = APP_NAME
