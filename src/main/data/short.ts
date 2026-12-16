import type { ChannelFilters, ChannelQuery, MediaItem, Page } from '../../contract/types'
import { getText } from '../playback/network'
import { list, positive, row, text } from './normalize'

/**
 * 短剧频道的数据来源。
 *
 * 豆瓣没有短剧这个门类，所以这一栏不由豆瓣供片：片源（苹果CMS 那类采集接口）自己就有
 * 「短剧」分类，还细分出「AI漫剧」「爽文短剧」「古装仙侠」等，直接从它们的分类里取。
 * 播放不走这里——播放器按标题在全部片源里找线路，和豆瓣条目一样能播。
 *
 * 分类名各家不统一（同一批内容有的叫「短剧」有的叫「爽文短剧」），所以先按名字归一，
 * 归不上的就不出现在筛选项里，宁可少一个分类也不给出点进去是空的分区。
 */

/**
 * 短剧频道里的分类，按展示顺序。
 *
 * 各片源对同一批内容叫法不同（「年代穿越」有的写「穿越年代」，「漫剧」有的写「AI漫剧」），
 * 这里统一成一套名字；match 负责把某一家的叫法认到这一档上。
 * 只有真的取到内容的分类才会出现在界面上，不会给出点进去是空的分区。
 */
export const SHORT_GENRES: ReadonlyArray<{ name: string; match: RegExp }> = [
  { name: '短剧', match: /^短剧$/ },
  { name: 'AI动漫', match: /AI漫剧|^漫剧$|AI短剧/ },
  { name: '都市', match: /现代都市|都市/ },
  { name: '古装', match: /古装仙侠|古装短剧/ },
  { name: '穿越', match: /穿越年代|年代穿越|穿越/ },
  { name: '甜宠', match: /言情总裁|女频恋爱|甜宠/ },
  { name: '重生', match: /重生/ },
  { name: '悬疑', match: /脑洞悬疑|悬疑短剧/ },
  { name: '反转', match: /反转爽剧|反转/ },
  { name: '逆袭', match: /爽文短剧|成长逆袭|逆袭/ },
]

/** 擦边内容不进短剧频道 */
const EXCLUDED = /擦边|写真|伦理|三级/

/**
 * 片源里哪些分类属于短剧：名称落在上面这套叫法里，或者干脆叫「短剧」。
 * 电影分类（古装片、悬疑片）也带这些字，所以必须靠这份白名单把它们挡在外面。
 */
const SHORT_CATEGORY = /短剧|漫剧|现代都市|古装仙侠|穿越年代|年代穿越|言情总裁|女频恋爱|重生民国|脑洞悬疑|反转爽剧|爽文短剧|成长逆袭/
const isShortCategory = (name: string) => !EXCLUDED.test(name) && SHORT_CATEGORY.test(name)

/**
 * 一次最多用几个片源。候选是全部启用源，探到有内容的才占名额——
 * 死源（连不上）和冷却中的源不再白占，后面那些「短剧」库存大的源才轮得到。
 * 用太多慢，用太少覆盖不够；筛选项和列表必须用同一批，否则会出现空分类。
 */
const MAX_SOURCES = 10
/**
 * 一次最多探几个源。探到一次就把分类表缓存六小时，所以多探几个不亏；
 * 设上限是为了用户自己加了一堆源时不至于一进频道就发上百个请求。
 */
const MAX_CANDIDATES = 24
const CATEGORY_TTL_MS = 6 * 60 * 60 * 1000
/** 取一次分类最多等这么久。个别片源会吊死连接，不设上限整页就一直是骨架屏。 */
const READ_TIMEOUT_MS = 7000
/** 反复失败的片源记一笔，十分钟内不再去问它，免得每次进频道都重等一遍 */
const FAILURE_TTL_MS = 10 * 60 * 1000
/** 只是偶发一次失败（线路抖一下）就别记这么久，一分钟后可以再试 */
const FAILURE_RETRY_MS = 60 * 1000
/** 连败到这个次数才按十分钟关小黑屋 */
const FAILURE_PATIENCE = 3
/** 同时探几个片源。一口气全问会把自己的网络打满，反而把大源（魔都三万条）问成超时 */
const PROBE_CONCURRENCY = 4

export interface ShortSourceRef {
  key: string
  name: string
  api: string
  priority: number
}

export type FetchText = (url: string, signal?: AbortSignal) => Promise<string>

interface Category { id: string; name: string }

const plain = (value: string) => value.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()

/** 各片源的分类表，六小时内只取一次 */
export class ShortDramaSource {
  private categories = new Map<string, { at: number; value: Category[] }>()
  private failed = new Map<string, { at: number; count: number }>()

  constructor(private readonly options: {
    sources: () => Promise<ShortSourceRef[]>
    fetchText: FetchText
    imageUrl?: (url: string) => string
  }) {}

  private async read(url: string) {
    return JSON.parse(await this.options.fetchText(url, AbortSignal.timeout(READ_TIMEOUT_MS))) as { list?: unknown[]; pagecount?: unknown; class?: unknown[] }
  }

  private async categoriesOf(source: ShortSourceRef): Promise<Category[]> {
    const cached = this.categories.get(source.key)
    if (cached && Date.now() - cached.at < CATEGORY_TTL_MS) return cached.value
    const failure = this.failed.get(source.key)
    if (failure) {
      const cooldown = failure.count >= FAILURE_PATIENCE ? FAILURE_TTL_MS : FAILURE_RETRY_MS
      if (Date.now() - failure.at < cooldown) return []
    }
    const url = new URL(source.api)
    url.searchParams.set('ac', 'list')
    let payload
    try {
      payload = await this.read(url.toString())
    } catch (error) {
      const previous = this.failed.get(source.key)
      this.failed.set(source.key, { at: Date.now(), count: (previous?.count ?? 0) + 1 })
      throw error
    }
    this.failed.delete(source.key)
    const value = list(payload.class).flatMap(entry => {
      const row_ = row(entry)
      const id = text(String(row_.type_id ?? ''))
      const name = text(row_.type_name)
      return id && name && isShortCategory(name) ? [{ id, name }] : []
    })
    this.categories.set(source.key, { at: Date.now(), value })
    return value
  }

  /** 把界面上的分类名落到某个片源自己的叫法上 */
  private pick(categories: Category[], genre: string): Category | undefined {
    const wanted = SHORT_GENRES.find(rule => rule.name === genre)
    return wanted ? categories.find(item => wanted.match.test(item.name)) : undefined
  }

  /** 「全部」时的取档顺序：叫「短剧」的先，其次漫剧，再次名字里带短剧的，最后按片源自己的顺序 */
  private preferred(categories: Category[]): Category[] {
    const rank = (item: Category) => item.name === '短剧' ? 0 : item.name === '漫剧' ? 1 : item.name.includes('短剧') ? 2 : 3
    return categories
      .map((item, index) => ({ item, index, rank: rank(item) }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map(entry => entry.item)
  }

  /** 这一家还能不能出片：分类表取不到、或者一个短剧分类都没有，都不该占名额 */
  private async usable(source: ShortSourceRef): Promise<boolean> {
    try {
      return (await this.categoriesOf(source)).length > 0
    } catch {
      return false
    }
  }

  /** 本次真正要问的片源：探得通且有短剧分类的，按优先级取前几个 */
  private async readySources(): Promise<ShortSourceRef[]> {
    const all = (await this.options.sources()).slice(0, MAX_CANDIDATES)
    const usable: ShortSourceRef[] = []
    let next = 0
    // 排队探，不一次性全捅出去：并发打满时大源反而会超时被误判成死源。
    const worker = async () => {
      while (next < all.length) {
        const source = all[next]!
        next += 1
        if (await this.usable(source)) usable.push(source)
      }
    }
    await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, all.length) }, worker))
    return usable
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
      .slice(0, MAX_SOURCES)
  }

  /** 取一档的一页。分类是空的不算错，交回空列表让上层决定换下一档 */
  private async pageOf(source: ShortSourceRef, category: Category, page: number) {
    const url = new URL(source.api)
    url.searchParams.set('ac', 'detail')
    url.searchParams.set('t', category.id)
    url.searchParams.set('pg', String(page))
    const payload = await this.read(url.toString())
    const rows = list(payload.list)
    return {
      items: rows.flatMap(raw => this.item(source, row(raw))),
      more: rows.length > 0 && page < Number(payload.pagecount ?? 1),
    }
  }

  /** 各片源里实际存在哪些分类，用于拼筛选项 */
  async filters(): Promise<ChannelFilters> {
    const sources = await this.readySources()
    const found = await Promise.allSettled(sources.map(source => this.categoriesOf(source)))
    const names = new Set<string>()
    for (const result of found) {
      if (result.status !== 'fulfilled') continue
      for (const item of result.value) for (const rule of SHORT_GENRES) {
        if (rule.match.test(item.name)) names.add(rule.name)
      }
    }
    return { genres: SHORT_GENRES.map(rule => rule.name).filter(name => names.has(name)), regions: [], years: [] }
  }

  async channel(query: ChannelQuery, cursor?: string): Promise<Page<MediaItem>> {
    const page = Math.max(1, Number(cursor) || 1)
    const sources = await this.readySources()
    /**
     * 一个片源这一页出什么：选了分类就问那一档，空着就是这一家没有，不拿别的分类凑数；
     * 「全部」按偏好顺序取前两档，但那两档里有空的就换后面的——有的源「短剧」分类建着
     * 却一部没有，内容全在同级的「古装仙侠」「现代都市」里。
     */
    const lane = async (source: ShortSourceRef) => {
      const categories = await this.categoriesOf(source)
      if (query.genre) {
        const only = this.pick(categories, query.genre)
        return only ? this.pageOf(source, only, page) : { items: [], more: false }
      }
      const queue = this.preferred(categories)
      for (let round = 0; round < 2 && queue.length > 0; round += 1) {
        const batch = queue.splice(0, 2)
        const parts = await Promise.all(batch.map(async category => {
          try {
            return await this.pageOf(source, category, page)
          } catch {
            return undefined
          }
        }))
        const filled = parts.filter((part): part is { items: MediaItem[]; more: boolean } => Boolean(part && part.items.length > 0))
        if (filled.length > 0) return { items: filled.flatMap(part => part.items), more: filled.some(part => part.more) }
      }
      return { items: [], more: false }
    }
    const lanes = await Promise.allSettled(sources.map(lane))
    const seen = new Set<string>()
    const items: MediaItem[] = []
    let more = false
    for (const lane of lanes) {
      if (lane.status !== 'fulfilled') continue
      more = more || lane.value.more
      for (const item of lane.value.items) {
        const key = plain(item.title)
        if (!key || seen.has(key)) continue
        seen.add(key)
        items.push(item)
      }
    }
    return { items, next: more ? String(page + 1) : null }
  }

  private item(source: ShortSourceRef, raw: Record<string, unknown>): MediaItem[] {
    const id = text(String(raw.vod_id ?? ''))
    const title = text(raw.vod_name)
    if (!id || !title) return []
    const poster = text(raw.vod_pic)
    const typeName = text(raw.type_name)
    const year = positive(raw.vod_year)
    const status = text(raw.vod_remarks)
    const synopsis = text(raw.vod_blurb) ?? text(raw.vod_content)?.replace(/<[^>]+>/g, '').trim()
    const episodes = episodesOf(text(raw.vod_play_url))
    return [{
      id: `sd-${source.key}-${id}`,
      type: 'short',
      title,
      genres: typeName ? [typeName] : [],
      poster: poster ? this.artwork(poster) : null,
      backdrop: null,
      ...(year ? { year } : {}),
      ...(status ? { status } : {}),
      ...(episodes > 1 ? { episodes } : {}),
      ...(synopsis ? { synopsis } : {}),
    }]
  }

  /** 海报走 artwork 中继（片源图片不在豆瓣白名单里）；一张图挂掉不该连累整条线路 */
  private artwork(url: string): string | null {
    try {
      return this.options.imageUrl?.(url) ?? url
    } catch {
      return null
    }
  }

  async detail(id: string): Promise<MediaItem> {
    const parsed = /^sd-([a-z0-9]+)-(.+)$/i.exec(id)
    if (!parsed) throw new Error('条目不存在')
    const [, key, vodId] = parsed
    const source = (await this.options.sources()).find(item => item.key === key)
    if (!source) throw new Error('条目不存在')
    const url = new URL(source.api)
    url.searchParams.set('ac', 'detail')
    url.searchParams.set('ids', vodId!)
    const raw = list((await this.read(url.toString())).list).map(row)[0]
    if (!raw) throw new Error('条目不存在')
    const item = this.item(source, raw)[0]
    if (!item) throw new Error('条目不存在')
    return item
  }
}

/** 从 vod_play_url 里数出集数：「第1集$地址#第2集$地址」，一段就是一集 */
function episodesOf(playUrl: string | undefined): number {
  if (!playUrl) return 0
  const group = playUrl.split('$$$')[0] ?? ''
  return group.split('#').filter(part => part.includes('$') && part.split('$')[1]?.trim()).length
}
