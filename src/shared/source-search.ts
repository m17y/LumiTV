import type { MediaItem } from '../contract/types'
import { classifySourceType } from './playback-rules'

/**
 * Items that exist only inside one source, addressed as `sf-<source>-<vodId>`.
 *
 * The 豆瓣-first pipeline needs a metadata id before it can find anything. This prefix is the
 * other way in: a row a source returned for a keyword, carrying enough to open and play on its
 * own, so a title 豆瓣 does not have is still reachable.
 */
export const SOURCE_ITEM_PREFIX = 'sf-'

export type SourceSearchGroup = {
  sourceKey: string
  sourceName: string
  /** 这条线路答了多久，线路上有没有这部片看它和 items。 */
  ms: number
  items: MediaItem[]
}

export type SourceSearchResult = {
  query: string
  groups: SourceSearchGroup[]
  errors: { source: string; message: string }[]
  took: number
}

// 分隔符用下划线：线路 key 只允许 [a-z0-9-]（可以带短横），vid 又可能带短横或下划线，
// 只有下划线能保证从第一个下划线切开时两边都还原得回来。
export function sourceItemId(sourceKey: string, vodId: string): string {
  return SOURCE_ITEM_PREFIX + sourceKey + '_' + vodId
}

export function parseSourceItemId(id: string): { sourceKey: string; vodId: string } | undefined {
  const match = /^sf-([a-z0-9-]{1,32})_(.+)$/.exec(id)
  if (!match) return undefined
  return { sourceKey: match[1]!, vodId: match[2]! }
}

const text = (value: unknown): string => typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : ''

/**
 * One source row as a card. `type` decides how playback later matches this work, so it comes from
 * the source's own category; without one the row is worthless as an entry point.
 */
export function sourceSearchItem(sourceKey: string, raw: Record<string, unknown>, artwork?: (url: string) => string | null): MediaItem | undefined {
  const vodId = text(raw.vod_id)
  const title = text(raw.vod_name)
  if (!vodId || !title) return undefined
  const type = classifySourceType(text(raw.type_name))
  if (!type) return undefined
  const year = Number.parseInt(text(raw.vod_year), 10)
  const poster = text(raw.vod_pic)
  const remark = text(raw.vod_remarks)
  const typeName = text(raw.type_name)
  return {
    id: sourceItemId(sourceKey, vodId),
    type,
    title,
    genres: typeName ? [typeName] : [],
    poster: poster ? (artwork?.(poster) ?? poster) : null,
    backdrop: null,
    ...(Number.isFinite(year) && year > 1800 ? { year } : {}),
    ...(remark ? { status: remark } : {}),
  }
}
