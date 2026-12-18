import { getText } from '../playback/network'
import { hongguoSiteUrl, parseHongguoDetail, parseHongguoList, hongguoDetailUrl, hongguoListUrl, type HongguoDetail, type HongguoList } from '../../shared/hongguo'
import type { HongguoApi } from '../../shared/api'

/**
 * 红果短剧的目录。数据来自官方网页版，不是 App 接口——App 的取流要一整套签名，
 * 未签名一律回空响应（详见 src/shared/hongguo.ts 顶部的说明）。
 *
 * 封面和试看片段都必须换成本机服务的地址：内容策略只允许从 127.0.0.1 取图片和媒体，
 * 远程地址在渲染层会被直接拒掉。
 */
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.6 Mobile/15E148 Safari/604.1',
  Accept: 'text/html,application/xhtml+xml',
  'Accept-Language': 'zh-CN,zh;q=0.9',
}

const TTL = 10 * 60 * 1000

export class HongguoService implements HongguoApi {
  private readonly pages = new Map<string, { at: number; value: HongguoList }>()
  private readonly details = new Map<string, { at: number; value: HongguoDetail }>()
  private readonly relay: (url: string) => string
  private readonly image: (url: string) => string
  private readonly browse: (url: string) => Promise<void>

  /**
   * @param relay 让渲染层播得动的地址；内容策略只放行本机服务。
   * @param image 封面同样走本机中转。
   * @param browse 用系统浏览器打开红果官网。
   */
  constructor(relay: (url: string) => string, image: (url: string) => string, browse: (url: string) => Promise<void>) {
    this.relay = relay
    this.image = image
    this.browse = browse
  }

  async open(seriesId?: string): Promise<void> {
    await this.browse(hongguoSiteUrl(seriesId))
  }

  private artwork(url: string): string {
    if (!url) return ''
    try {
      return this.image(url)
    } catch {
      return ''
    }
  }

  private media(url: string): string {
    try {
      return this.relay(url)
    } catch {
      return ''
    }
  }

  private async read(url: string): Promise<string> {
    const { text } = await getText(url, { timeoutMs: 20_000, headers: HEADERS }, 6 * 1024 * 1024)
    return text
  }

  async list(kind: string, page = 1): Promise<HongguoList> {
    const key = hongguoListUrl(kind, page)
    const cached = this.pages.get(key)
    if (cached && Date.now() - cached.at < TTL) return cached.value
    const parsed = parseHongguoList(await this.read(key))
    if (!parsed.series.length) throw new Error('红果这一页没有内容，稍后再试')
    const value = { ...parsed, series: parsed.series.map(entry => ({ ...entry, cover: this.artwork(entry.cover) })) }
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
      cover: this.artwork(parsed.cover),
      previews: parsed.previews.map(entry => ({ ...entry, url: this.media(entry.url) })).filter(entry => Boolean(entry.url)),
    }
    this.details.set(seriesId, { at: Date.now(), value })
    return value
  }
}
