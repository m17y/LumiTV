import type { MediaType } from '../../contract/types'
import { normalizeAndThinDanmu } from './codec'
import { pickEpisodeLink, sanitizeSearchKeyword, scoreCandidate, stripSeasonSuffix } from './matcher'
import { fetchBilibiliComments, getBilibiliEpisodes, searchBilibili } from './sources/bilibili'
import { fetchIqiyiComments, getIqiyiEpisodes, searchIqiyi } from './sources/iqiyi'
import { fetchMangoComments, getMangoEpisodes, searchMango } from './sources/mango'
import { fetchTencentComments, getTencentEpisodes, searchTencent } from './sources/tencent'
import { fetchYoukuComments, getYoukuEpisodes, searchYouku } from './sources/youku'
import {
  MAX_COMMENTS_PER_EPISODE,
  type DanmuCandidate,
  type DanmuCandidateSummary,
  type DanmuEpisodeLink,
  type DanmuFetchRequest,
  type DanmuFetchResult,
  type DanmuPlatform,
  type RawDanmuComment,
} from './types'

interface ProviderAdapter {
  platform: DanmuPlatform
  search: (keyword: string, signal?: AbortSignal) => Promise<DanmuCandidate[]>
  episodes: (candidate: DanmuCandidate, signal?: AbortSignal) => Promise<DanmuEpisodeLink[]>
  comments: (episodeUrl: string, signal?: AbortSignal) => Promise<RawDanmuComment[]>
}

const DEFAULT_ADAPTERS: Record<DanmuPlatform, ProviderAdapter> = {
  tencent: { platform: 'tencent', search: searchTencent, episodes: getTencentEpisodes, comments: fetchTencentComments },
  iqiyi: { platform: 'iqiyi', search: searchIqiyi, episodes: getIqiyiEpisodes, comments: fetchIqiyiComments },
  youku: { platform: 'youku', search: searchYouku, episodes: getYoukuEpisodes, comments: fetchYoukuComments },
  mango: { platform: 'mango', search: searchMango, episodes: getMangoEpisodes, comments: fetchMangoComments },
  bilibili: { platform: 'bilibili', search: searchBilibili, episodes: getBilibiliEpisodes, comments: fetchBilibiliComments },
}

/** One search can answer with candidates that lead nowhere; keep looking but stay bounded. */
const MAX_CANDIDATES_TRIED = 8
const TRY_BUDGET_MS = 12_000
const DEAD_LIST_TTL_MS = 90_000
const MAX_EPISODE_CACHE = 8
const MAX_SEARCH_CACHE = 24
const MAX_EPISODE_LIST_CACHE = 24
const CACHE_TTL_MS = 15 * 60_000

interface CacheEntry<T> {
  value: T
  expiresAt: number
}

function lruGet<T>(map: Map<string, CacheEntry<T>>, key: string): T | undefined {
  const entry = map.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= Date.now()) {
    map.delete(key)
    return undefined
  }
  map.delete(key)
  map.set(key, entry)
  return entry.value
}

function lruSet<T>(map: Map<string, CacheEntry<T>>, key: string, value: T, maxSize: number, ttlMs = CACHE_TTL_MS): void {
  map.delete(key)
  while (map.size >= maxSize) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs })
}

function platformOrderFor(type?: MediaType, preferred?: DanmuPlatform): DanmuPlatform[] {
  const base: DanmuPlatform[] = type === 'anime' || type === 'doc'
    ? ['bilibili', 'tencent', 'iqiyi', 'youku', 'mango']
    : type === 'variety'
      ? ['mango', 'tencent', 'iqiyi', 'youku', 'bilibili']
      : ['tencent', 'iqiyi', 'youku', 'mango', 'bilibili']
  return preferred ? [preferred, ...base.filter(p => p !== preferred)] : base
}

function toSummary(c: DanmuCandidate): DanmuCandidateSummary {
  return {
    id: c.id,
    platform: c.platform,
    platformLabel: c.platformLabel,
    title: c.title,
    year: c.year,
    type: c.type,
    episodeCount: c.episodeCount,
  }
}

export class DanmuService {
  private readonly episodeCache = new Map<string, CacheEntry<DanmuFetchResult>>()
  private readonly searchCache = new Map<string, CacheEntry<DanmuCandidate[]>>()
  private readonly episodeListCache = new Map<string, CacheEntry<DanmuEpisodeLink[]>>()
  private readonly deadListCache = new Map<string, number>()
  private readonly candidateIndex = new Map<string, CacheEntry<DanmuCandidate>>()
  private readonly inflight = new Map<string, AbortController>()
  private readonly adapters: Record<DanmuPlatform, ProviderAdapter>
  private readonly maxComments: number

  constructor(options?: {
    adapters?: Partial<Record<DanmuPlatform, ProviderAdapter>>
    maxComments?: number
  }) {
    this.adapters = { ...DEFAULT_ADAPTERS, ...options?.adapters }
    this.maxComments = options?.maxComments ?? MAX_COMMENTS_PER_EPISODE
  }

  cancel(requestKey = 'default'): void {
    const existing = this.inflight.get(requestKey)
    if (existing) {
      existing.abort()
      this.inflight.delete(requestKey)
    }
  }

  clear(): void {
    for (const controller of this.inflight.values()) controller.abort()
    this.inflight.clear()
    this.episodeCache.clear()
    this.searchCache.clear()
    this.episodeListCache.clear()
    this.deadListCache.clear()
    this.candidateIndex.clear()
  }

  cacheStats(): { episodes: number; searches: number; episodeLists: number } {
    return {
      episodes: this.episodeCache.size,
      searches: this.searchCache.size,
      episodeLists: this.episodeListCache.size,
    }
  }

  async searchCandidates(
    keyword: string,
    type?: MediaType,
    preferredPlatform?: DanmuPlatform,
    signal?: AbortSignal,
  ): Promise<DanmuCandidate[]> {
    const clean = sanitizeSearchKeyword(keyword)
    if (!clean) return []

    const order = platformOrderFor(type, preferredPlatform)
    const cacheKey = `${clean}|${order.join(',')}`
    const cached = lruGet(this.searchCache, cacheKey)
    if (cached) return cached

    const settled = await Promise.allSettled(
      order.map(platform => this.adapters[platform].search(clean, signal)),
    )
    if (signal?.aborted) return []

    const all: DanmuCandidate[] = []
    for (const res of settled) {
      if (res.status === 'fulfilled' && Array.isArray(res.value)) {
        for (const cand of res.value) {
          lruSet(this.candidateIndex, cand.id, cand, 128)
          all.push(cand)
        }
      }
    }
    lruSet(this.searchCache, cacheKey, all, MAX_SEARCH_CACHE)
    return all
  }

  private async getCandidateEpisodes(candidate: DanmuCandidate, signal?: AbortSignal): Promise<DanmuEpisodeLink[]> {
    const cached = lruGet(this.episodeListCache, candidate.id)
    if (cached) return cached
    // 一条线路要是连分集都问不出来，短时间内别再问它一遍：每换一集都白等几百毫秒。
    const dead = this.deadListCache.get(candidate.id)
    if (dead !== undefined && dead > Date.now()) return []
    const links = await this.adapters[candidate.platform].episodes(candidate, signal)
    if (!signal?.aborted) {
      if (links.length) lruSet(this.episodeListCache, candidate.id, links, MAX_EPISODE_LIST_CACHE)
      else this.deadListCache.set(candidate.id, Date.now() + DEAD_LIST_TTL_MS)
    }
    return links
  }

  async fetch(request: DanmuFetchRequest): Promise<DanmuFetchResult> {
    const slot = request.requestKey || 'default'
    this.cancel(slot)
    const controller = new AbortController()
    this.inflight.set(slot, controller)
    const { signal } = controller

    try {
      const queryTitle = sanitizeSearchKeyword(request.keyword || request.title)
      if (!queryTitle) return { comments: [], candidates: [], totalRaw: 0 }

      const cacheKey = [
        request.workId ?? queryTitle,
        request.keyword ?? '',
        request.episode,
        request.episodeTitle ?? '',
        request.platform ?? '',
        request.candidateId ?? '',
      ].join('|')

      const cached = lruGet(this.episodeCache, cacheKey)
      if (cached) return cached

      const aliases = [
        ...(request.originalTitle ? [request.originalTitle] : []),
        ...(request.aliases ?? []),
      ].filter(Boolean)

      const order = platformOrderFor(request.type, request.platform)
      let ranked: DanmuCandidate[] = []

      // If caller selected a specific candidate already in memory, prioritize it first.
      const explicitCandidate = request.candidateId ? lruGet(this.candidateIndex, request.candidateId) : undefined

      const primarySearch = await this.searchCandidates(queryTitle, request.type, request.platform, signal)
      if (signal.aborted) return { comments: [], candidates: [], totalRaw: 0 }

      let pool = primarySearch
      const seasonless = stripSeasonSuffix(queryTitle)
      if (!pool.length && seasonless && seasonless !== queryTitle) {
        pool = await this.searchCandidates(seasonless, request.type, request.platform, signal)
        if (signal.aborted) return { comments: [], candidates: [], totalRaw: 0 }
      }

      const scored = pool
        .map(cand => ({
          cand,
          score: scoreCandidate(cand, queryTitle, aliases, request.year, request.type, request.platform),
          orderIndex: order.indexOf(cand.platform),
        }))
        .filter(entry => entry.score >= 0)
        .sort((a, b) => b.score - a.score || a.orderIndex - b.orderIndex)

      // Deduplicate keeping top candidates across platforms (max 15 shown to user).
      // Order stays the search order even when a source was picked by hand: moving the
      // picked chip to the front makes the list jump under the pointer after every click.
      const uniqueCandidates: DanmuCandidate[] = []
      const seenIds = new Set<string>()
      for (const entry of scored) {
        if (seenIds.has(entry.cand.id)) continue
        seenIds.add(entry.cand.id)
        uniqueCandidates.push(entry.cand)
        if (uniqueCandidates.length >= 15) break
      }
      if (explicitCandidate && !seenIds.has(explicitCandidate.id)) uniqueCandidates.push(explicitCandidate)

      ranked = request.platform
        ? uniqueCandidates.filter(c => c.platform === request.platform).concat(uniqueCandidates.filter(c => c.platform !== request.platform))
        : uniqueCandidates

      const summaries = uniqueCandidates.map(toSummary)
      if (!ranked.length) {
        const empty: DanmuFetchResult = { comments: [], candidates: summaries, totalRaw: 0, emptyReason: 'no-match' }
        lruSet(this.episodeCache, cacheKey, empty, MAX_EPISODE_CACHE, 2 * 60_000)
        return empty
      }

      // An explicitly picked source is honoured alone: the viewer asked for that one.
      // Otherwise walk every scored candidate — a line that answers the search but has
      // no episodes for the work (dead show id, region-locked show) must not hide the
      // line behind it, which is how automatic matching used to come back empty.
      const tryList = explicitCandidate ? [explicitCandidate] : ranked.slice(0, MAX_CANDIDATES_TRIED)
      const isMovie = request.type === 'movie'
      const deadline = Date.now() + TRY_BUDGET_MS
      let seenEpisode = false
      // 连分集都问不出来的线路，让面板标出来：观众不该点了才发现是空的。
      const dead: string[] = []

      for (const candidate of tryList) {
        if (signal.aborted) return { comments: [], candidates: summaries, totalRaw: 0 }
        if (Date.now() > deadline) break
        const episodes = await this.getCandidateEpisodes(candidate, signal)
        if (signal.aborted) return { comments: [], candidates: summaries, totalRaw: 0 }
        if (!episodes.length) dead.push(candidate.id)
        const link = pickEpisodeLink(episodes, request.episode, request.episodeTitle, isMovie)
        if (!link) continue
        seenEpisode = true

        const raw = await this.adapters[candidate.platform].comments(link.url, signal)
        if (signal.aborted) return { comments: [], candidates: summaries, totalRaw: 0 }
        if (!raw.length) continue

        const { comments, totalRaw } = normalizeAndThinDanmu(raw, this.maxComments)
        if (!comments.length) continue

        const result: DanmuFetchResult = {
          comments,
          platform: candidate.platform,
          platformLabel: candidate.platformLabel,
          matchedTitle: candidate.title,
          candidateId: candidate.id,
          candidates: summaries,
          totalRaw,
          ...(dead.length ? { dead } : {}),
        }
        lruSet(this.episodeCache, cacheKey, result, MAX_EPISODE_CACHE)
        return result
      }

      const empty: DanmuFetchResult = {
        comments: [],
        candidates: summaries,
        totalRaw: 0,
        emptyReason: seenEpisode ? 'no-comments' : 'no-episode',
        ...(dead.length ? { dead } : {}),
      }
      lruSet(this.episodeCache, cacheKey, empty, MAX_EPISODE_CACHE, 2 * 60_000)
      return empty
    } finally {
      if (this.inflight.get(slot) === controller) this.inflight.delete(slot)
    }
  }
}
