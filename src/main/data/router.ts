import type { ChannelFilters, ChannelQuery, DataSource, MediaItem, MediaType, Page } from '../../contract/types'
import type { DoubanDataSource } from './douban'
import type { ShortDramaSource } from './short'
import type { SourceItemCatalog } from './source-items'

/**
 * 把短剧频道接到豆瓣数据源上。
 *
 * 六个频道里只有短剧不由豆瓣供片，其余全部原样转给豆瓣。这样上层（IPC、渲染层）
 * 拿到的仍然是一个数据源，不用知道哪一栏换了出处。
 */
export class ShortDramaCatalog {
  constructor(private readonly base: DoubanDataSource, private readonly short: ShortDramaSource, private readonly sourceItems?: SourceItemCatalog) {}

  private static readonly isShort = (id: string) => id.startsWith('sd-')
  private static readonly isSourceItem = (id: string) => id.startsWith('sf-')

  home() { return this.base.home() }

  filters(type: MediaType): Promise<ChannelFilters> {
    return type === 'short' ? this.short.filters() : this.base.filters(type)
  }

  channel(type: MediaType, query: ChannelQuery, cursor?: string): Promise<Page<MediaItem>> {
    return type === 'short' ? this.short.channel(query, cursor) : this.base.channel(type, query, cursor)
  }

  detail(id: string) {
    if (ShortDramaCatalog.isSourceItem(id)) return this.sourceItem(id)
    return ShortDramaCatalog.isShort(id) ? this.short.detail(id) : this.base.detail(id)
  }

  private sourceItem(id: string): Promise<MediaItem> {
    if (!this.sourceItems) return Promise.reject(new Error('条目不存在'))
    return this.sourceItems.detail(id)
  }

  /** 播放前要拿条目本体，短剧条目只能从它自己那个片源取 */
  subject(id: string, signal?: AbortSignal) {
    if (ShortDramaCatalog.isSourceItem(id)) return this.sourceItem(id)
    return ShortDramaCatalog.isShort(id) ? this.short.detail(id) : this.base.subject(id, signal)
  }

  /** 短剧没有相关推荐，宁可不显示这一栏也不凑数 */
  related(id: string) {
    return ShortDramaCatalog.isShort(id) || ShortDramaCatalog.isSourceItem(id) ? Promise.resolve<MediaItem[]>([]) : this.base.related(id)
  }

  /** 收藏和历史里可能混着短剧和片源条目，按原顺序取回，取不到的略过 */
  async byIds(ids: string[]): Promise<MediaItem[]> {
    const local = new Map<string, MediaItem>()
    const own = ids.filter(id => ShortDramaCatalog.isShort(id) || ShortDramaCatalog.isSourceItem(id))
    await Promise.allSettled([...new Set(own)].map(async id => {
      local.set(id, await this.detail(id))
    }))
    const rest = ids.filter(id => !local.has(id))
    const base = rest.length ? await this.base.byIds(rest) : []
    const found = new Map<string, MediaItem>(base.map(item => [item.id, item]))
    return ids.flatMap(id => {
      const item = local.get(id) ?? found.get(id)
      return item ? [item] : []
    })
  }

  search(query: string) { return this.base.search(query) }
  suggest(query: string) { return this.base.suggest(query) }
  titleHints(query: string) { return this.base.titleHints(query) }
  hotSearches() { return this.base.hotSearches() }
  flush() { return this.base.flush() }

  // 豆瓣专有的几个入口原样转发：影人、片单、本机片库都属于豆瓣那一侧，短剧用不到。
  /** 豆瓣元数据（别名、总集数）只对豆瓣条目有意义；短剧条目没有，问就是没有。 */
  getMetadata(id: string) {
    return ShortDramaCatalog.isShort(id) || ShortDramaCatalog.isSourceItem(id) ? undefined : this.base.getMetadata(id)
  }
  person(...args: Parameters<DoubanDataSource['person']>) { return this.base.person(...args) }
  personWorks(...args: Parameters<DoubanDataSource['personWorks']>) { return this.base.personWorks(...args) }
  libraryPage(...args: Parameters<DoubanDataSource['libraryPage']>) { return this.base.libraryPage(...args) }
}

export type CatalogData = ShortDramaCatalog
export type { DataSource }
