/**
 * 红果短剧（hongguoduanju.com）——官方网页版的数据。
 *
 * 为什么走网页而不是 App 接口：红果 App 的取流要 X-Gorgon / X-Argus / X-Ladon 一整套
 * 签名，未签名请求上游直接回 HTTP 200 + 0 字节（2026-10 起按端点封的）。网页版不用签名，
 * 但只放出前几集：`accessible_episode_cnt` 一般就是 3，而且只给 360p 的试看片段。
 * 所以这里拿的是「目录 + 简介 + 试看」，看全集仍需去官方客户端。
 */

import type { Quality } from '../contract/types'

export const HONGGUO_ORIGIN = 'https://hongguoduanju.com'

/** 没有试看片段时，把观众送去的地方；带上剧集就是官网那一部剧的页面。 */
export const HONGGUO_SITE = 'https://www.hongguoduanju.com/'

export function hongguoSiteUrl(seriesId?: string): string {
  return /^\d{6,}$/.test(seriesId ?? '') ? HONGGUO_ORIGIN + '/detail?series_id=' + seriesId : HONGGUO_SITE
}

/** 网页上的一级分类。key 就是地址里的那一段。 */
export const HONGGUO_KINDS = [
  { key: 'real-drama', name: '真人剧' },
  { key: 'comic-drama', name: '漫剧' },
  { key: 'ai-drama', name: 'AI剧' },
] as const

export type HongguoKind = (typeof HONGGUO_KINDS)[number]['key']

export type HongguoSeries = {
  id: string
  title: string
  cover: string
  intro: string
  tags: string[]
  /** 总集数。 */
  episodes: number
  /** 网页能直接播的集数，通常是前 3 集。 */
  freeEpisodes: number
  rating: number
}

export type HongguoList = {
  series: HongguoSeries[]
  page: number
  totalPages: number
  total: number
}

export type HongguoDetail = HongguoSeries & {
  /** 可直接播放的片段，从第 1 集开始编号。 */
  previews: { episode: number; url: string }[]
}

/** 桌面端实验：红果 App 接口给的一集。 */
export type HongguoEpisode = {
  number: number
  id: string
  title?: string
  /** 服务端禁止播这一集时为 false。 */
  playable: boolean
}

/** 桌面端实验：已经取流并解密完的一集，url 是 127.0.0.1 的本地地址。 */
export type HongguoPlayback = {
  url: string
  duration: number
  /** 选中的清晰度标签（如 720p）。 */
  definition: string
}

type Json = Record<string, unknown>

const objectOf = (value: unknown): Json => (value && typeof value === 'object' ? value as Json : {})
const arrayOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const textOf = (value: unknown): string => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '')
const numberOf = (value: unknown): number => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * 页面把数据塞在 `window._ROUTER_DATA = {...}` 里，后面还会跟别的脚本，
 * 所以不能按行取，得按大括号配对把它整段抠出来。
 */
export function hongguoRouterData(html: string): Json {
  const marker = html.indexOf('_ROUTER_DATA')
  if (marker < 0) return {}
  const start = html.indexOf('{', marker)
  if (start < 0) return {}
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < html.length; index += 1) {
    const char = html[index]!
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        try {
          return objectOf(JSON.parse(html.slice(start, index + 1)))
        } catch {
          return {}
        }
      }
    }
  }
  return {}
}

/** 一页剧集。分类页把列表放在 `recommendList`，分页信息在 `pagination`。 */
export function hongguoSeriesOf(value: unknown): HongguoSeries | null {
  const row = objectOf(value)
  const id = textOf(row.series_id)
  const title = textOf(row.series_name).trim()
  if (!id || !title) return null
  return {
    id,
    title,
    cover: textOf(row.series_cover),
    intro: textOf(row.series_intro).trim(),
    tags: arrayOf(row.tags).map(textOf).filter(Boolean).slice(0, 6),
    episodes: numberOf(row.episode_cnt),
    freeEpisodes: numberOf(row.accessible_episode_cnt),
    rating: numberOf(row.rating),
  }
}

export function parseHongguoList(html: string): HongguoList {
  const loader = objectOf(hongguoRouterData(html).loaderData)
  const page = objectOf(loader['category_$'])
  const rows = arrayOf(page.recommendList).map(hongguoSeriesOf).filter((item): item is HongguoSeries => item !== null)
  const pagination = objectOf(page.pagination)
  return {
    series: rows,
    page: numberOf(pagination.pageNum) || 1,
    totalPages: numberOf(pagination.totalPages) || 1,
    total: numberOf(pagination.total) || rows.length,
  }
}

const VIDEO_ID = /^v1_[A-Za-z0-9_-]+$/

/** 官方网页播放器的地址规律：`/video/public/<vid>/360p.mp4`，只有 360p 这一档。 */
export function hongguoPreviewUrl(videoId: string): string {
  return VIDEO_ID.test(videoId) ? HONGGUO_ORIGIN + '/video/public/' + videoId + '/360p.mp4' : ''
}

export function parseHongguoDetail(html: string): HongguoDetail {
  const loader = objectOf(hongguoRouterData(html).loaderData)
  const page = objectOf(loader.detail_page)
  const detail = objectOf(page.seriesDetail)
  const series = hongguoSeriesOf(detail)
  if (!series) throw new Error('红果这部剧的页面读不出信息')
  const social = objectOf(page.seriesSocialInfo)
  const previews = arrayOf(detail.vid_list)
    .map(textOf)
    .map(hongguoPreviewUrl)
    .filter(Boolean)
    .map((url, index) => ({ episode: index + 1, url }))
  return { ...series, rating: series.rating || numberOf(social.rating), previews, freeEpisodes: previews.length || series.freeEpisodes }
}

export function hongguoListUrl(kind: string, page = 1): string {
  const safe = HONGGUO_KINDS.some(entry => entry.key === kind) ? kind : HONGGUO_KINDS[0].key
  return HONGGUO_ORIGIN + '/category/' + safe + (page > 1 ? '?page=' + page : '')
}

export function hongguoDetailUrl(seriesId: string): string {
  return HONGGUO_ORIGIN + '/detail?series_id=' + encodeURIComponent(seriesId)
}

/** 设置里的清晰度（1080P）对应的流高度（1080）。4K 只有 1080p 及以下可用，就取最高的。 */
const HONGGUO_TARGET_HEIGHT: Record<Quality, number> = { '4K': 2160, '1080P': 1080, '720P': 720, '480P': 480 }

/** 从一组流里挑一档：先找不超过目标高度里最高的一档，没有就取最低的。只要普通 MP4。 */
export function pickHongguoStream<T extends { url?: string; hls?: boolean; dash?: boolean; height?: number; definition?: string }>(streams: T[], quality: Quality): T | undefined {
  // 红果的 definition 是「360p」这种档位；竖屏流的 height 是像素高（360p 常是 640），
  // 跟设置里的清晰度不是一个量纲，所以先看 definition，再退到 height。
  const heightOf = (stream: T) => {
    const label = Number((stream.definition ?? '').replace(/p$/i, ''))
    return Number.isFinite(label) && label > 0 ? label : stream.height ?? 0
  }
  const candidates = streams.filter(stream => Boolean(stream.url) && !stream.hls && !stream.dash)
  if (!candidates.length) return undefined
  const sorted = [...candidates].sort((a, b) => heightOf(a) - heightOf(b))
  const target = HONGGUO_TARGET_HEIGHT[quality] ?? 1080
  const under = sorted.filter(stream => heightOf(stream) <= target)
  return under[under.length - 1] ?? sorted[0]
}
