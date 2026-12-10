import { decodeHtmlEntities, md5, parseBilibiliDanmakuBytes } from '../codec'
import { danmuGetJson, danmuRequest, runPool } from '../http'
import { extractEpisodeNumberFromTitle } from '../matcher'
import {
  PLATFORM_LABELS,
  type DanmuCandidate,
  type DanmuEpisodeLink,
  type RawDanmuComment,
} from '../types'

/**
 * Core Bilibili danmu provider extracted from huangxd-/danmu_api/danmu_api/sources/bilibili.js.
 */

const WBI_MIXIN_KEY_TABLE = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
]

let wbiCache: { key: string; expiresAt: number } | undefined

async function getWbiMixinKey(signal?: AbortSignal): Promise<string> {
  const now = Date.now()
  if (wbiCache && wbiCache.expiresAt > now) return wbiCache.key
  try {
    const { data } = await danmuGetJson<{
      code?: number
      data?: { wbi_img?: { img_url?: string; sub_url?: string } }
    }>('https://api.bilibili.com/x/web-interface/nav', {
      signal,
      timeoutMs: 5000,
      headers: { Referer: 'https://www.bilibili.com/' },
    })
    const imgUrl = data?.data?.wbi_img?.img_url ?? ''
    const subUrl = data?.data?.wbi_img?.sub_url ?? ''
    const raw = (imgUrl.split('/').pop()?.split('.')[0] ?? '') + (subUrl.split('/').pop()?.split('.')[0] ?? '')
    if (raw.length >= 64) {
      const key = WBI_MIXIN_KEY_TABLE.map(i => raw[i] ?? '').join('').slice(0, 32)
      wbiCache = { key, expiresAt: now + 3600_000 }
      return key
    }
  } catch { /* Fall back to default mixin key. */ }
  return 'dba4a5925b345b4598b7452c75070bca'
}

function signWbiParams(params: Record<string, string | number>, mixinKey: string): string {
  const signed: Record<string, string | number> = { ...params, wts: Math.floor(Date.now() / 1000) }
  const query = Object.keys(signed)
    .sort()
    .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(String(signed[k] ?? ''))}`)
    .join('&')
  return `${query}&w_rid=${md5(query + mixinKey)}`
}

function mapBilibiliType(raw: string): string {
  const lower = raw.toLowerCase()
  if (lower.includes('电影') || lower.includes('movie')) return '电影'
  if (lower.includes('番剧') || lower.includes('国创') || lower.includes('动漫') || lower.includes('anime')) return '动漫'
  if (lower.includes('纪录片') || lower.includes('documentary')) return '纪录片'
  if (lower.includes('综艺') || lower.includes('variety')) return '综艺'
  return '电视剧'
}

export async function searchBilibili(keyword: string, signal?: AbortSignal): Promise<DanmuCandidate[]> {
  try {
    const mixinKey = await getWbiMixinKey(signal)
    const searchType = async (type: 'media_bangumi' | 'media_ft') => {
      const qs = signWbiParams({ keyword, search_type: type }, mixinKey)
      const { data } = await danmuGetJson<{
        code?: number
        data?: {
          result?: Array<{
            season_id?: number | string
            bvid?: string
            title?: string
            org_title?: string
            season_type_name?: string
            ep_size?: number
            pubtime?: number
            pubdate?: number | string
            eps?: Array<{ id?: number | string; title?: string; long_title?: string; index_title?: string }>
          }>
        }
      }>(`https://api.bilibili.com/x/web-interface/wbi/search/type?${qs}`, {
        signal,
        timeoutMs: 6000,
        headers: { Referer: 'https://www.bilibili.com/' },
      })
      return data?.code === 0 && Array.isArray(data.data?.result) ? data.data.result : []
    }

    const [bangumi, ft] = await Promise.all([searchType('media_bangumi'), searchType('media_ft')])
    const results: DanmuCandidate[] = []
    const seen = new Set<string>()
    for (const item of [...bangumi, ...ft]) {
      const mediaId = item.season_id ? `ss${item.season_id}` : item.bvid ? `bv${item.bvid}` : ''
      if (!mediaId || seen.has(mediaId)) continue
      const title = decodeHtmlEntities(String(item.title ?? '').replace(/<[^>]+>/g, '')).replace(/:/g, '：').trim()
      if (!title) continue
      const orgTitle = decodeHtmlEntities(String(item.org_title ?? '').replace(/<[^>]+>/g, '')).trim()
      let year: number | undefined
      if (typeof item.pubtime === 'number' && item.pubtime > 0) year = new Date(item.pubtime * 1000).getFullYear()
      else if (typeof item.pubdate === 'number' && item.pubdate > 0) year = new Date(item.pubdate * 1000).getFullYear()
      else if (typeof item.pubdate === 'string' && /^\d{4}/.test(item.pubdate)) year = parseInt(item.pubdate.slice(0, 4), 10)
      const mediaType = mapBilibiliType(item.season_type_name ?? '')
      seen.add(mediaId)
      results.push({
        id: `bilibili:${mediaId}`,
        platform: 'bilibili',
        platformLabel: PLATFORM_LABELS.bilibili,
        title,
        year,
        type: mediaType,
        episodeCount: mediaType === '电影' ? 1 : (Number(item.ep_size) || undefined),
        mediaId,
        aliases: orgTitle && orgTitle !== title ? [orgTitle] : undefined,
      })
    }
    return results
  } catch {
    return []
  }
}

export async function getBilibiliEpisodes(candidate: DanmuCandidate, signal?: AbortSignal): Promise<DanmuEpisodeLink[]> {
  try {
    if (candidate.mediaId.startsWith('ss')) {
      const seasonId = candidate.mediaId.slice(2)
      const apis = [
        `https://api.bilibili.com/pgc/view/web/season?season_id=${encodeURIComponent(seasonId)}`,
        `https://api.bilibili.com/pgc/web/season/section?season_id=${encodeURIComponent(seasonId)}`,
      ]
      for (const api of apis) {
        const { data } = await danmuGetJson<{
          code?: number
          result?: {
            episodes?: Array<{ id?: number | string; cid?: number | string; aid?: number | string; title?: string; long_title?: string; show_title?: string; duration?: number }>
            main_section?: { episodes?: Array<{ id?: number | string; cid?: number | string; aid?: number | string; title?: string; long_title?: string; show_title?: string; duration?: number }> }
          }
        }>(api, { signal, timeoutMs: 6000, headers: { Referer: 'https://www.bilibili.com/' } })
        const raw = data?.code === 0 ? (data.result?.main_section?.episodes ?? data.result?.episodes ?? []) : []
        if (!raw.length) continue
        return raw.filter(ep => ep.id && ep.cid).map((ep, idx) => {
          const label = ep.show_title || `${/^\d+$/.test(String(ep.title ?? '')) ? `第${ep.title}话` : (ep.title ?? `第${idx + 1}话`)} ${ep.long_title ?? ''}`.trim()
          const durSec = ep.duration ? Math.round(ep.duration / 1000) : 0
          return {
            number: extractEpisodeNumberFromTitle(ep.title ?? label) ?? idx + 1,
            title: label,
            url: `https://www.bilibili.com/bangumi/play/ep${ep.id}?cid=${ep.cid}&aid=${ep.aid ?? ''}&dur=${durSec}`,
          }
        })
      }
      return []
    }

    if (candidate.mediaId.startsWith('bv')) {
      const bvid = candidate.mediaId.slice(2)
      const { data } = await danmuGetJson<{
        code?: number
        data?: { aid?: number; pages?: Array<{ cid?: number; page?: number; part?: string; duration?: number }> }
      }>(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
        signal,
        timeoutMs: 6000,
        headers: { Referer: 'https://www.bilibili.com/' },
      })
      const pages = data?.code === 0 ? (data.data?.pages ?? []) : []
      return pages.filter(p => p.cid).map((p, idx) => ({
        number: p.page ?? idx + 1,
        title: (p.part || `P${p.page ?? idx + 1}`).trim(),
        url: `https://www.bilibili.com/video/${bvid}?cid=${p.cid}&aid=${data?.data?.aid ?? ''}&dur=${p.duration ?? 0}`,
      }))
    }
    return []
  } catch {
    return []
  }
}

export async function fetchBilibiliComments(episodeUrl: string, signal?: AbortSignal): Promise<RawDanmuComment[]> {
  try {
    const parsed = new URL(episodeUrl)
    let cid = parsed.searchParams.get('cid') ?? ''
    let aid = parsed.searchParams.get('aid') ?? ''
    let duration = Number(parsed.searchParams.get('dur')) || 0

    if (!cid && episodeUrl.includes('/bangumi/play/ep')) {
      const epId = episodeUrl.match(/ep(\d+)/)?.[1]
      if (epId) {
        const { data } = await danmuGetJson<{
          code?: number
          result?: { episodes?: Array<{ id?: number | string; cid?: number | string; aid?: number | string; duration?: number }> }
        }>(`https://api.bilibili.com/pgc/view/web/season?ep_id=${epId}`, { signal, timeoutMs: 5000 })
        const ep = data?.result?.episodes?.find(e => String(e.id) === epId)
        if (ep?.cid) {
          cid = String(ep.cid)
          aid = ep.aid ? String(ep.aid) : ''
          duration = ep.duration ? Math.round(ep.duration / 1000) : 0
        }
      }
    }
    if (!cid) return []

    // Bilibili seg.so splits into 6-minute (360s) protobuf segments; cap at 25 segments (2.5 hours).
    const maxSegments = duration > 0 ? Math.min(25, Math.max(1, Math.ceil(duration / 360))) : 12
    const out: RawDanmuComment[] = []
    const batchSize = 4
    for (let start = 1; start <= maxSegments; start += batchSize) {
      if (signal?.aborted) break
      const indices = Array.from({ length: Math.min(batchSize, maxSegments - start + 1) }, (_, i) => start + i)
      const results = await runPool(indices, batchSize, async segIndex => {
        const url = aid
          ? `https://api.bilibili.com/x/v2/dm/web/seg.so?type=1&oid=${encodeURIComponent(cid)}&pid=${encodeURIComponent(aid)}&segment_index=${segIndex}`
          : `https://api.bilibili.com/x/v2/dm/web/seg.so?type=1&oid=${encodeURIComponent(cid)}&segment_index=${segIndex}`
        try {
          const res = await danmuRequest(url, { signal, timeoutMs: 5000, rawBinary: true })
          if (res.status !== 200 || !res.body.length) return { ok: false, items: [] as RawDanmuComment[] }
          return { ok: true, items: parseBilibiliDanmakuBytes(res.body) }
        } catch {
          return { ok: false, items: [] as RawDanmuComment[] }
        }
      }, signal)
      let hitEnd = false
      for (const item of results) {
        if (item?.ok && item.items.length) out.push(...item.items)
        else if (!item?.ok) hitEnd = true
      }
      if (hitEnd) break
    }
    return out
  } catch {
    return []
  }
}
