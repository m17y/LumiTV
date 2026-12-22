import type { Quality } from '../contract/types'
import type { HongguoApi, HongguoDetail, HongguoList } from '../shared/api'
import type { HongguoEpisode, HongguoPlayback } from '../shared/hongguo'
import { hongguoDetailUrl, hongguoSiteUrl, hongguoListUrl, parseHongguoDetail, parseHongguoList } from '../shared/hongguo'
import { MobileHongguoExperimental } from './hongguo-experimental'
import { nativeAction, proxyFetch, proxyImageUrl, proxyMediaUrl } from './native-bridge'

/**
 * 红果短剧在手机壳里的取数。和别的源一样走壳的字节代理——红果只认手机 UA，
 * 而且 WebView 直接取远程封面/视频会被跨域挡掉，两样都得换成本机代理地址。
 */
const TTL = 10 * 60 * 1000
const REFERER = 'https://hongguoduanju.com/'

export interface MobileHongguoOptions {
  /** 设置里的清晰度；实验取流按它选档。 */
  quality?: () => Promise<Quality>
  /** 实验开关是否打开（设置 → 红果实验）。 */
  enabled?: () => Promise<boolean>
  experimental?: MobileHongguoExperimental
}

export class MobileHongguoService implements HongguoApi {
  private readonly pages = new Map<string, { at: number; value: HongguoList }>()
  private readonly details = new Map<string, { at: number; value: HongguoDetail }>()
  private readonly experimental: MobileHongguoExperimental

  constructor(options: MobileHongguoOptions = {}) {
    this.experimental = options.experimental ?? new MobileHongguoExperimental({
      quality: options.quality ?? (async () => '1080P'),
      enabled: options.enabled,
    })
  }

  /** 红果实验（手机）：走 App 的签名接口，拿全部分集。 */
  episodes(seriesId: string): Promise<HongguoEpisode[]> {
    return this.experimental.episodes(seriesId)
  }

  /** 红果实验（手机）：取一集的流、在 WebView 里解密，交给壳的本地地址。 */
  play(seriesId: string, episode: number): Promise<HongguoPlayback> {
    return this.experimental.play(seriesId, episode)
  }

  /** 手机壳收到 open-url 一律交给系统浏览器，不在应用里开新窗口。 */
  async open(seriesId?: string): Promise<void> {
    await nativeAction('open-url', { url: hongguoSiteUrl(seriesId) })
  }

  private async read(url: string): Promise<string> {
    const result = await proxyFetch(url, { timeoutMs: 20_000, publicOnly: true })
    if (!result.text) throw new Error('红果没有返回内容，网络可能被拦了')
    return result.text
  }

  async list(kind: string, page = 1): Promise<HongguoList> {
    const key = hongguoListUrl(kind, page)
    const cached = this.pages.get(key)
    if (cached && Date.now() - cached.at < TTL) return cached.value
    const parsed = parseHongguoList(await this.read(key))
    if (!parsed.series.length) throw new Error('红果这一页没有内容，稍后再试')
    const value = { ...parsed, series: parsed.series.map(entry => ({ ...entry, cover: proxyImageUrl(entry.cover) ?? '' })) }
    this.pages.set(key, { at: Date.now(), value })
    return value
  }

  async detail(seriesId: string): Promise<HongguoDetail> {
    if (!/^\d{6,}$/.test(seriesId)) throw new Error('红果剧集 ID 无效')
    const cached = this.details.get(seriesId)
    if (cached && Date.now() - cached.at < TTL) return cached.value
    const parsed = parseHongguoDetail(await this.read(hongguoDetailUrl(seriesId)))
    const value = {
      ...parsed,
      cover: proxyImageUrl(parsed.cover) ?? '',
      previews: parsed.previews.map(entry => ({ ...entry, url: proxyMediaUrl(entry.url, REFERER) })),
    }
    this.details.set(seriesId, { at: Date.now(), value })
    return value
  }
}
