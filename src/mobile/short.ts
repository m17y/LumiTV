import { ShortDramaSource, type ShortSourceRef } from '../main/data/short'
import { proxyFetch, proxyImageUrl } from './native-bridge'

/**
 * 手机上的短剧频道。
 *
 * 逻辑与桌面端同一份（`ShortDramaSource`），差别只在取数：手机上不能直接发请求，
 * 得走本机代理，否则跨域拦在半路。分类表、空分类换档、失败冷却这些都在共用代码里。
 */
export function mobileShortChannel(sources: () => Promise<ShortSourceRef[]>) {
  return new ShortDramaSource({
    sources,
    fetchText: async (url, signal) => {
      const response = await proxyFetch(url, { timeoutMs: 8000, publicOnly: true, signal })
      if (response.status < 200 || response.status >= 300) throw new Error('Source HTTP ' + response.status)
      return response.text
    },
    // 片源图片不在豆瓣白名单里，和桌面端一样走图片中继
    imageUrl: url => proxyImageUrl(url) ?? url,
  })
}

export const isShortId = (id: string) => id.startsWith('sd-')
