import type { MediaItem } from '../../contract/types'
import type { PlaySource } from '../../shared/playback-rules'
import { parseSourceItemId, sourceSearchItem } from '../../shared/source-search'

type RawVod = Record<string, unknown>
const READ_TIMEOUT_MS = 9000

/**
 * 只在某一条线路上存在的条目。
 *
 * 直接搜索拿到的是一行片源数据，没有豆瓣 id 可用；这类条目由来源线路自己给出详情，
 * 所以必须记住它属于哪条线路，而不是再回豆瓣认领一次。
 */
export class SourceItemCatalog {
  constructor(private readonly options: {
    sources: () => Promise<PlaySource[]>
    fetchText: (url: string, signal?: AbortSignal) => Promise<string>
    imageUrl?: (url: string) => string | null
  }) {}

  static readonly isSourceItem = (id: string) => id.startsWith('sf-')

  async detail(id: string): Promise<MediaItem> {
    const parsed = parseSourceItemId(id)
    if (!parsed) throw new Error('条目不存在')
    const sources = await this.options.sources()
    const source = sources.find(entry => entry.key === parsed.sourceKey)
    if (!source) throw new Error('条目不存在')
    const url = new URL(source.api)
    url.searchParams.set('ac', 'detail')
    url.searchParams.set('ids', parsed.vodId)
    const payload = JSON.parse(await this.options.fetchText(url.toString(), AbortSignal.timeout(READ_TIMEOUT_MS))) as { list?: RawVod[] }
    const rows = Array.isArray(payload.list) ? payload.list : []
    const raw = rows.find(row => String(row.vod_id ?? '') === parsed.vodId) ?? rows[0]
    const item = raw && sourceSearchItem(source.key, raw, this.options.imageUrl)
    if (!item) throw new Error('条目不存在')
    return item
  }
}
