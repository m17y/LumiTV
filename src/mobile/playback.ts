import type { MediaItem, Playback, Quality } from '../contract/types'
import { episodeToPlay } from '../contract/rules'
import { extra } from '../copy.extra'
import type { Availability, PlaybackRuntimeRules, PlaySources } from '../shared/api'
import { parseSourceItemId, sourceSearchItem, type SourceSearchGroup, type SourceSearchResult } from '../shared/source-search'
import { customLines, needsCustomDetail, readCustomCatalogue, readCustomDetail, resolveCustomEpisode } from '../shared/custom-catalogue'
import { checkRoutePool, enabledSources, isCustomSource, routeUrl, type CustomRoutes, type RoutePool } from '../shared/custom-routes'
import { hlsChapters } from '../shared/playback-chapters'
import { hlsAttributes, hlsFirstByteRange, hlsRangeOffset } from '../shared/hls'
import { sha256Hex } from '../shared/hash'
import { EMPTY_SOURCE_RULES } from '../shared/source-rules'
import {
  hasEpisodeNumber,
  classifySourceType,
  hlsPlaylistDuration,
  manifestVariants,
  matchRecord,
  numbering,
  parseLines,
  positionalKeys,
  qualityRank,
  runOf,
  sameIssue,
  workTerms,
  type Episode,
  type Line,
  type PlaySource,
  type RawVod,
  type SourceRules,
  type WorkHints,
} from '../shared/playback-rules'
import { filterPlaylist, rewritePlaylist } from '../main/playback/filter'
import { compareDelivery, playbackMargin, PLAYBACK_HEADROOM, type DeliveryScore } from '../main/playback/delivery'
import { isMp4Head } from '../main/playback/media-head'
import { align } from '../shared/rules/switch-alignment'
import type { AlignInput, AlignmentResult, SourceHealthGlobalView, SourceHealthSnapshot } from '../shared/rules/types'
import type { AlignmentConfig, BudgetConfig, BufferConfig } from '../shared/rules/config'
import { getNativeConfigSync, proxyFetch, proxyImageUrl, proxyMediaUrl, registerPlaylist } from './native-bridge'
import { rememberNetTarget, upstreamTarget } from './netmeter'
import { nativeMediaUrl } from '../shared/tvbox-service'
import { readRoute } from './custom-routes'
import type { LocalSpiders } from '../shared/local-spiders'
import { mobileSourceRules } from './source-rules'
import { runPool } from './danmu-http'
import { checkAbort, consume, deadline } from './cancellation'
import { jsonBytes, MemoryCache } from './memory-cache'
import type { MobileDoubanService } from './douban'

interface Candidate {
  source: PlaySource
  rules: SourceRules
  vodId: string
  lines: Line[]
  dubbed: boolean
  /** How long this route took to answer for this work, in ms. */
  ms?: number
  weak: boolean
}

interface CatalogueResult {
  items: Candidate[]
  single: boolean
  failed: boolean
  defaultRulesError?: Error
}

interface Catalogue extends CatalogueResult {
  complete?: Promise<CatalogueResult>
}

interface ResolvedOption {
  source: PlaySource
  rules: SourceRules
  episode: Episode
  candidateId: string
}

interface PreparedOption {
  firstMedia: string
  mediaRange?: ReturnType<typeof hlsFirstByteRange>
  mediaSeconds?: number
  format: Playback['format']
  shown?: Quality
  publish(signal: AbortSignal): Promise<Playback>
}

interface ResolveOptions {
  quality: Quality
  retry?: boolean
  userRetry?: boolean
  failure?: 'probe' | 'stall'
  from?: string
  episodeKey?: string
  failedCandidates?: string[]
}

interface CalibrationFile {
  alignment: AlignmentConfig
  buffer: BufferConfig
  budget: BudgetConfig
}

const CATALOGUE_TTL = 5 * 60_000
const CATALOGUE_GRACE_MS = 1_200
const CATALOGUE_TIMEOUT_MS = 14_000
const CATALOGUE_CONCURRENCY = 6
/**
 * 苹果 CMS 的搜索结果按热度/时间排序：同名的衍生剧、预告、AI 短片会挤在前面，目标剧集常常
 * 落在第 2、3 页（实测《狂飙》在 360zy 第 2 页、guangsu/wujin 第 3 页、hongniu 第 4 页）。
 * 只查第 1 页会把整部剧漏掉，桌面端与 TV 端都按 pg 翻页，这里对齐同样的深度。
 */
const CATALOGUE_MAX_PAGES = 3
const STARTUP_PROBE_MS = 9_000
const CANDIDATE_PROBE_MS = 3_500
const NATIVE_STARTUP_PROBE_MS = 15_000
const NATIVE_CANDIDATE_PROBE_MS = 12_000
const STARTUP_PICTURE_WAIT_MS = 600
const OPTIONAL_TRACK_TIMEOUT_MS = 1_000
const PLAYBACK_TTL = 45_000
const selectionKey = (id: string, episode: number, episodeKey?: string) => [id, episodeKey ?? episode].join(':')
const PLAYBACK_HEADERS = {
  Accept: '*/*',
  'User-Agent':
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
}

function needsNativePlugin(source: PlaySource) {
  return isCustomSource(source) && (source.custom.plugin?.kind === 'jar' || Boolean(source.custom.parserJar))
}

function candidateProbeMs(source: PlaySource) {
  return needsNativePlugin(source) ? NATIVE_CANDIDATE_PROBE_MS : CANDIDATE_PROBE_MS
}

function numberedLine(line: Line) {
  return numbering(line).numeric
}

function uniqueNumberedEpisode(line: Line, number: number): Episode | undefined {
  const info = numbering(line)
  if (info.numeric) return info.byNumber.get(number)
  const matches = line.episodes.filter(entry => entry.number === number && hasEpisodeNumber(entry, line.episodes.length))
  return matches.length === 1 ? matches[0] : undefined
}

function matchesByNumber(line: Line | undefined, episode: number): boolean {
  return Boolean(line && (numberedLine(line) || uniqueNumberedEpisode(line, episode)))
}

function hasDistinctTitles(line: Line) {
  const titles = line.episodes.map(entry => entry.title)
  return titles.every(Boolean) && new Set(titles).size === titles.length
}

function catalogueReference(lines: Line[]) {
  const reliable = lines.filter(line => numberedLine(line) || hasDistinctTitles(line))
  return (reliable.length ? reliable : lines).reduce<Line | undefined>((best, line) => {
    if (!best || line.episodes.length > best.episodes.length) return line
    if (line.episodes.length === best.episodes.length && numberedLine(line) && !numberedLine(best)) return line
    return best
  }, undefined)
}

function referenceCatalogue(candidates: Candidate[]) {
  const verified = candidates.filter(candidate => !candidate.weak)
  return catalogueReference((verified.length ? verified : candidates).flatMap(candidate => candidate.lines))
}

/** Keep explicit episode numbers in their display slots and fill the gaps with named entries in source order. */
function orderMixedEpisodes(line: Line): Line {
  const entries = line.episodes
  if (numberedLine(line)) return line
  const slots = new Map<number, Episode | undefined>()
  for (const entry of entries) {
    if (hasEpisodeNumber(entry, entries.length) && entry.number! <= entries.length) {
      slots.set(entry.number!, slots.has(entry.number!) ? undefined : entry)
    }
  }
  if (!slots.size) return line
  const fixed = new Set(slots.values())
  const remaining = entries.filter(entry => !fixed.has(entry))
  let next = 0
  return { ...line, episodes: entries.map((_, i) => slots.get(i + 1) ?? remaining[next++]!) }
}

const HLS_RENDITION_TYPES = ['AUDIO', 'SUBTITLES', 'CLOSED-CAPTIONS', 'VIDEO']

async function probeMedia(option: PreparedOption, signal: AbortSignal) {
  const limit = option.format === 'mp4' ? 16 * 1024 : 128 * 1024
  const started = performance.now()
  const range = option.mediaRange
  const response = await fetch(option.firstMedia, { headers: { Range: range?.header ?? 'bytes=0-' + (limit - 1) }, signal })
  const reader = response.body?.getReader()
  const head = new Uint8Array(16 * 1024)
  let received = 0
  let complete = false
  try {
    if (!response.ok || !reader) throw new Error(extra.sourceUnavailable)
    const length = response.headers.has('Content-Encoding') ? NaN : Number(response.headers.get('Content-Length') ?? NaN)
    let skip = range ? hlsRangeOffset(range, response.status, response.headers.get('Content-Range'), length) : 0
    const wanted = Math.min(limit, range?.length ?? limit)
    while (received < wanted) {
      const chunk = await reader.read()
      if (chunk.done) {
        if (range) throw new Error(extra.sourceUnavailable)
        complete = response.status === 200
        break
      }
      const start = Math.min(skip, chunk.value.length)
      skip -= start
      const count = Math.min(chunk.value.length - start, wanted - received)
      if (received < head.length) head.set(chunk.value.subarray(start, start + Math.min(count, head.length - received)), received)
      received += count
    }
  } finally { void reader?.cancel().catch(() => {}) }
  const prefix = head.subarray(0, received)
  const invalid = option.format === 'mp4' ? !isMp4Head(prefix) : received < 16 ||
    /^(?:<\s*[!?a-z]|\{\s*"|\[\s*\{|#EXTM3U)/i.test(new TextDecoder().decode(prefix.subarray(0, 128)).trimStart())
  if (invalid) throw new Error(extra.sourceUnavailable)
  const total = range?.length ?? Number(response.headers.get('Content-Range')?.match(/\/(\d+)$/)?.[1] ??
    (response.status === 200 ? response.headers.get('Content-Length') : undefined))
  return playbackMargin(option.mediaSeconds, total, received, performance.now() - started, complete || received === range?.length)
}

function hlsTag(name: string, attributes: Map<string, string>): string {
  return '#EXT-X-' + name + ':' + [...attributes].map(([key, value]) => key + '=' + value).join(',')
}

function selectedMaster(manifest: { text: string; url: URL }, picked: { url: string; bandwidth: number; quality?: Quality }) {
  const lines = manifest.text.split(/\r?\n/).map(line => line.trim())
  const streamLine = lines.find((line, index) => line.startsWith('#EXT-X-STREAM-INF:') &&
    manifestVariants([line, lines[index + 1] ?? ''].join('\n'), manifest.url)
      .some(variant => variant.url === picked.url && variant.bandwidth === picked.bandwidth && variant.quality === picked.quality))
  if (!streamLine) return undefined
  const stream = hlsAttributes(streamLine)
  const renditions = lines.flatMap(line => {
    if (!line.startsWith('#EXT-X-MEDIA:')) return []
    const attributes = hlsAttributes(line)
    const type = attributes.get('TYPE') ?? ''
    const group = attributes.get('GROUP-ID')
    if (!HLS_RENDITION_TYPES.includes(type) || !group || stream.get(type) !== group) return []
    return [{ attributes, type, uri: attributes.get('URI')?.slice(1, -1) }]
  })
  if (!renditions.length) return undefined
  return { base: manifest.url, stream, renditions, headers: lines.filter(line =>
    /^#EXT-X-(?:VERSION:|INDEPENDENT-SEGMENTS$|START:|SESSION-KEY:)/.test(line)) }
}

export class MobilePlaybackService {
  private readonly sourceRules = mobileSourceRules(() => this.clearCatalogues())
  private subjectResolver?: (id: string) => Promise<MediaItem>
  /** The rules the catalogue last loaded, so the line picker can list every route without awaiting them. */
  private rulesSnapshot?: SourceRules
  private runtimeRulesFlight?: Promise<PlaybackRuntimeRules>
  private readonly catalogues = new MemoryCache<Catalogue>(48, 8 * 1024 * 1024)
  private readonly catalogueFlights = new Map<string, Promise<Catalogue>>()
  private readonly playbacks = new MemoryCache<{ playback: Playback; playlistRevision?: number }>(48, 512 * 1024)
  private readonly playbackFlights = new Map<string, Promise<Playback>>()
  private readonly selectedSource = new MemoryCache<string>(512, 128 * 1024)
  private readonly pendingSelections = new Map<string, { id: number; sourceKey: string | undefined }>()
  private readonly sourceStats = new Map<string, { ok: number; fail: number; play: number; stall: number }>()
  private readonly catalogueListeners = new Set<(id: string) => void>()
  private poolSignal?: AbortSignal
  private nextSelectionId = 1
  private playlistRevision = 0
  private playlistPublishes = Promise.resolve()
  private readonly registeredAt = new WeakMap<Playback, number>()

  constructor(private readonly douban: MobileDoubanService, private readonly routes: CustomRoutes, private readonly spiders: LocalSpiders | undefined = routes.spiders) {}

  private clearCatalogues() {
    this.catalogues.clear()
    this.catalogueFlights.clear()
    this.playbacks.clear()
    this.playbackFlights.clear()
  }

  private async updateSourcePool(): Promise<RoutePool> {
    const pool = await this.routes.pool()
    checkRoutePool(pool)
    if (this.poolSignal !== pool.signal) {
      this.poolSignal = pool.signal
      this.clearCatalogues()
      this.selectedSource.clear()
      this.pendingSelections.clear()
    }
    return pool
  }

  onCatalogueUpdate(listener: (id: string) => void): () => void {
    this.catalogueListeners.add(listener)
    return () => { this.catalogueListeners.delete(listener) }
  }

  async builtInSources(): Promise<string[]> {
    return enabledSources((await this.sourceRules.load()).sources).map(source => source.name)
  }

  /**
   * 短剧频道要用到的片源清单。和内置片源同一份规则，只是这里要带着接口地址，
   * 频道要直接去问它们各自的分类。
   */
  async channelSources(): Promise<Array<{ key: string; name: string; api: string; priority: number }>> {
    return enabledSources((await this.sourceRules.load()).sources)
      .map(source => ({ key: source.key, name: source.name, api: source.api, priority: source.priority }))
  }

  /**
   * 豆瓣之外的条目（短剧、片源条目）只能从别处取，播放前拿条目本体的那一步要能问别人。
   */
  setSubjectResolver(resolve: (id: string) => Promise<MediaItem>) {
    this.subjectResolver = resolve
  }

  async playbackRules(): Promise<PlaybackRuntimeRules> {
    if (!this.runtimeRulesFlight) {
      this.runtimeRulesFlight = fetch('./resources/rule-calibration.json')
        .then(res => res.json() as Promise<CalibrationFile>)
        .then(raw => ({
          alignment: {
            basisVersion: raw.alignment.basisVersion,
            ratioTolerance: raw.alignment.ratioTolerance!,
            absoluteToleranceSec: raw.alignment.absoluteToleranceSec!,
            historyConsistencyRatio: raw.alignment.historyConsistencyRatio!,
            workSpreadFactor: raw.alignment.workSpreadFactor!,
            windowSeconds: raw.alignment.windowSeconds!,
            sampleLimit: raw.alignment.sampleLimit!,
            frameBudgetMs: raw.alignment.frameBudgetMs!,
            similarityThreshold: raw.alignment.similarityThreshold!,
            offsetTtlDays: raw.alignment.offsetTtlDays!,
            takeoverHeadroomFactor: raw.alignment.takeoverHeadroomFactor!,
          },
          buffer: {
            startupTargetSec: raw.buffer.startupTargetSec!,
            startupWindowSec: raw.buffer.startupWindowSec!,
            playingLowSec: raw.buffer.playingLowSec!,
            playingRiseWindowSec: raw.buffer.playingRiseWindowSec!,
            seekLowSec: raw.buffer.seekLowSec!,
            stallPositionSec: raw.buffer.stallPositionSec!,
          },
          budget: {
            maxSwitchesPerEpisode: raw.budget.maxSwitchesPerEpisode!,
            minIntervalSec: raw.budget.minIntervalSec!,
            failedSourceCooldownSec: raw.budget.failedSourceCooldownSec!,
          },
        }))
    }
    return this.runtimeRulesFlight
  }

  private scoreSource(source: PlaySource, mixed: boolean): number {
    const stat = this.sourceStats.get(source.key)
    // Built-in priorities and imported site order use different scales.
    const base = mixed ? 100 : 100 + source.priority * (isCustomSource(source) ? 3 : -3)
    if (!stat) return base
    const total = stat.ok + stat.fail
    const reliability = total > 0 ? (stat.ok / total) * 40 : 20
    const penalty = stat.stall > 5 ? Math.min(25, stat.stall * 0.5) : 0
    return base + reliability - penalty
  }

  private async querySource(source: PlaySource, rules: SourceRules, item: MediaItem, hints: WorkHints, term: string, signal: AbortSignal) {
    const started = performance.now()
    const excluded = new Set(source.excludedRecordIds ?? [])
    const matched: Candidate[] = []
    const seenVod = new Set<string>()
    let failed = false
    // 这个源这次压根没给出可用答复（连不上、超时、返回的不是 JSON）。
    // 换个片名再问一次也不会有结果，所以不用排队重试。
    let unreachable = false
    let detailRequests = 0

    const collect = async (rows: RawVod[]) => {
      for (let raw of rows) {
        const vodId = String(raw.vod_id ?? '')
        if (!vodId || seenVod.has(vodId) || excluded.has(vodId)) continue
        let hit = matchRecord(item, raw, hints)
        if (isCustomSource(source) && ((hit && !raw.vod_play_url) || needsCustomDetail(item, raw, hints.aliases)) && detailRequests++ < 4) {
          const exact = await readCustomDetail(source, readRoute, raw, signal, this.spiders).catch(() => { failed = true; return undefined })
          if (!exact) continue
          raw = exact
          hit = matchRecord(item, raw, hints)
        }
        if (!hit) continue
        const rawLines = isCustomSource(source) ? customLines(source, raw)
          : parseLines(String(raw.vod_play_from ?? ''), String(raw.vod_play_url ?? ''))
        const lines = hit.range ? rawLines.flatMap(l => { const r = runOf(l, hit.range!); return r ? [r] : [] }) : rawLines
        if (!lines.length) continue
        seenVod.add(vodId)
        matched.push({
          source,
          rules,
          vodId,
          ms: Math.round(performance.now() - started),
          lines: lines.map(orderMixedEpisodes),
          dubbed: /(?:国语|粤语|英语|日语|韩语)/.test(String(raw.vod_name ?? '')),
          weak: Boolean(hit.weak) || isCustomSource(source) && (!Number.parseInt(String(raw.vod_year ?? ''), 10) || !classifySourceType(raw.type_name ?? '')),
        })
      }
    }

    try {
      if (isCustomSource(source)) {
        const parsed = await readCustomCatalogue(source, readRoute, { wd: term, pg: '1' }, signal, this.spiders)
        if (!Array.isArray(parsed.list)) throw new Error(extra.sourceUnavailable)
        await collect(parsed.list)
      } else {
        for (let page = 1; page <= CATALOGUE_MAX_PAGES; page++) {
          const apiUrl = `${source.api}${source.api.includes('?') ? '&' : '?'}ac=videolist&wd=${encodeURIComponent(term)}&pg=${page}`
          let payload: { list?: RawVod[]; pagecount?: number } | undefined
          try {
            payload = await proxyFetch(apiUrl, { headers: PLAYBACK_HEADERS, timeoutMs: 6500, publicOnly: true, signal })
              .then(res => {
                if (res.status < 200 || res.status >= 300) throw new Error(extra.sourceUnavailable)
                return JSON.parse(res.text) as { list?: RawVod[]; pagecount?: number }
              })
          } catch (error) {
            // 第一页就失败说明该源不可达；后面的页失败只放弃剩余页，保留已经拿到的结果。
            if (page === 1) throw error
            break
          }
          if (!payload || !Array.isArray(payload.list)) {
            if (page === 1) throw new Error(extra.sourceUnavailable)
            break
          }
          await collect(payload.list)
          // 命中即停，不必把后面的页翻完。
          if (matched.length) break
          if (page >= Number(payload.pagecount ?? 1)) break
        }
      }
    } catch {
      failed = true
      unreachable = true
    }
    return { items: matched, failed: failed || signal.aborted, unreachable: unreachable || signal.aborted }
  }

/**
   * 关键词直接问每条线路，不经过豆瓣条目。
   *
   * 返回"线路 + 这条线路上有哪些片子"：每条线路报自己的耗时，界面据此显示延迟，
   * 观众也就知道哪条线路真的收录了这部片。命中项自带 \`sf-\` 前缀的 id，能直接打开和播放。
   */
  async searchByKeyword(query: string): Promise<SourceSearchResult> {
    const keyword = query.trim()
    const started = performance.now()
    if (!keyword) return { query: keyword, groups: [], errors: [], took: 0 }
    const pool = await this.updateSourcePool()
    checkRoutePool(pool)
    const rules = await this.sourceRules.load()
    this.rulesSnapshot = rules
    const sources = enabledSources(rules.sources, pool).sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
    const errors: { source: string; message: string }[] = []
    const settled = await runPool(sources, CATALOGUE_CONCURRENCY, async source => {
      checkRoutePool(pool)
      const signal = AbortSignal.any([AbortSignal.timeout(CATALOGUE_TIMEOUT_MS), pool.signal])
      const asked = performance.now()
      try {
        const rows: RawVod[] = isCustomSource(source)
          ? (await readCustomCatalogue(source, readRoute, { wd: keyword, pg: '1' }, signal, this.spiders)).list as RawVod[]
          : await (async () => {
            const apiUrl = `${source.api}${source.api.includes('?') ? '&' : '?'}ac=videolist&wd=${encodeURIComponent(keyword)}&pg=1`
            const res = await proxyFetch(apiUrl, { headers: PLAYBACK_HEADERS, timeoutMs: 6500, publicOnly: true, signal })
            if (res.status < 200 || res.status >= 300) throw new Error(extra.sourceUnavailable)
            return (JSON.parse(res.text) as { list?: RawVod[] }).list ?? []
          })()
        const excluded = new Set(source.excludedRecordIds ?? [])
        const items: MediaItem[] = []
        const seen = new Set<string>()
        for (const raw of (Array.isArray(rows) ? rows : []).slice(0, 40)) {
          const vodId = String(raw.vod_id ?? '')
          if (!vodId || seen.has(vodId) || excluded.has(vodId)) continue
          const item = sourceSearchItem(source.key, raw as Record<string, unknown>, proxyImageUrl)
          if (!item) continue
          seen.add(vodId)
          items.push(item)
        }
        return { sourceKey: source.key, sourceName: source.name, ms: Math.round(performance.now() - asked), items } as SourceSearchGroup
      } catch (error) {
        errors.push({ source: source.name, message: error instanceof Error ? error.message : String(error) })
        return undefined
      }
    }, pool.signal)
    const groups = settled.filter((entry): entry is SourceSearchGroup => entry !== undefined && entry.items.length > 0)
    groups.sort((a, b) => a.ms - b.ms)
    return { query: keyword, groups, errors, took: Math.round(performance.now() - started) }
  }

/**
   * 直接搜片源得到的条目：它自带线路和 vod_id，那条记录就是这部片本身，不用再按片名搜一遍。
   * 搜一遍反而可能命中同名的另一部，也可能因为线路改标题而搜不到。
   */
  private async sourceItemRecord(id: string, pool: RoutePool): Promise<{ item: MediaItem; source: PlaySource; rules: SourceRules; raw: RawVod } | undefined> {
    const parsed = parseSourceItemId(id)
    if (!parsed) return undefined
    checkRoutePool(pool)
    const rules = await this.sourceRules.load()
    this.rulesSnapshot = rules
    const source = [...enabledSources(rules.sources, pool), ...enabledSources([], pool)].find(entry => entry.key === parsed.sourceKey)
    if (!source) throw new Error(extra.sourceItemMissing)
    const signal = AbortSignal.any([AbortSignal.timeout(CATALOGUE_TIMEOUT_MS), pool.signal])
    const rows: RawVod[] = isCustomSource(source)
      ? (await readCustomCatalogue(source, readRoute, { ids: parsed.vodId }, signal, this.spiders)).list as RawVod[]
      : await (async () => {
        const apiUrl = `${source.api}${source.api.includes('?') ? '&' : '?'}ac=detail&ids=${encodeURIComponent(parsed.vodId)}`
        const res = await proxyFetch(apiUrl, { headers: PLAYBACK_HEADERS, timeoutMs: 6500, publicOnly: true, signal })
        if (res.status < 200 || res.status >= 300) throw new Error(extra.sourceUnavailable)
        return (JSON.parse(res.text) as { list?: RawVod[] }).list ?? []
      })()
    const raw = (Array.isArray(rows) ? rows : []).find(row => String(row.vod_id ?? '') === parsed.vodId)
    if (!raw) throw new Error(extra.sourceItemMissing)
    const item = sourceSearchItem(source.key, raw as Record<string, unknown>, proxyImageUrl)
    if (!item) throw new Error(extra.sourceItemMissing)
    return { item, source, rules, raw }
  }

  /** 条目本体（详情页用）。找不到就是找不到，不要回退成一次片名搜索。 */
  async sourceItem(id: string): Promise<MediaItem> {
    const pool = await this.updateSourcePool()
    const found = await this.sourceItemRecord(id, pool)
    if (!found) throw new Error(extra.sourceItemMissing)
    return found.item
  }

  private async searchSources(sources: PlaySource[], rules: SourceRules, item: MediaItem, hints: WorkHints, pool: RoutePool, onAnswer: (items: Candidate[]) => void) {
    checkRoutePool(pool)
    const terms = workTerms(item.title, hints.aliases).slice(0, 3)
    if (!terms.length || !sources.length) return { items: [], failed: false }
    const custom = sources.some(isCustomSource)
    const expires = performance.now() + CATALOGUE_TIMEOUT_MS
    const budget = custom ? undefined : deadline(pool.signal, CATALOGUE_TIMEOUT_MS)
    const signal = budget?.signal ?? pool.signal
    const queue = sources.map(source => ({ source, term: 0 }))
    const found = new Map<PlaySource, Candidate[]>()
    let next = 0, failed = false
    const worker = async () => {
      while (next < queue.length && !signal.aborted) {
        const index = next++
        const { source, term } = queue[index]!
        // Leave time for the remaining default catalogues even if every active request hangs.
        const waves = Math.ceil((sources.length - index) / CATALOGUE_CONCURRENCY)
        const slice = custom ? deadline(signal, CATALOGUE_TIMEOUT_MS) : rules.sources.length && waves > 1
          ? deadline(signal, Math.max(1, Math.floor((expires - performance.now()) / waves))) : undefined
        try {
          const result = await this.querySource(source, rules, item, hints, terms[term]!, slice?.signal ?? signal)
          failed ||= result.failed
          if (result.items.length) {
            found.set(source, result.items)
            onAnswer(result.items)
          } else if (!result.unreachable && term + 1 < terms.length) {
            // 只有"答了但没搜到"才值得换个更短的片名再问一次；
            // 连不上的源换片名照样连不上，重试只是把 6.5 秒的超时再花三遍。
            queue.push({ source, term: term + 1 })
          }
        } finally { slice?.dispose() }
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(sources.length, CATALOGUE_CONCURRENCY) }, worker))
      return { items: sources.flatMap(source => found.get(source) ?? []), failed: signal.aborted || failed }
    } finally {
      budget?.dispose()
    }
  }

  private async catalogue(id: string, pool: RoutePool, retry = false): Promise<Catalogue> {
    checkRoutePool(pool)
    if (!pool.builtInEnabled && !pool.sources.length) throw new Error(extra.customRouteNoneEnabled)
    const cached = this.catalogues.get(id)
    const staleRules = pool.builtInEnabled && this.sourceRules.usingFallback
    if (cached && (!retry || (!cached.failed && !cached.complete && !staleRules))) return cached
    if (retry) this.catalogues.delete(id)
    // 直接搜片源得到的条目自带线路和 vod_id：这是"已知那一条记录"，不需要按片名再搜，
    // 也就不该被同名片子抢先，或被线路改了标题搞丢。
    if (parseSourceItemId(id)) {
      const own = this.catalogueFlights.get(id)
      if (own) return own
      const direct = this.sourceItemRecord(id, pool).then((found): Catalogue => {
        if (!found) throw new Error(extra.sourceItemMissing)
        const lines = isCustomSource(found.source) ? customLines(found.source, found.raw)
          : parseLines(String(found.raw.vod_play_from ?? ''), String(found.raw.vod_play_url ?? ''))
        if (!lines.length) throw new Error(extra.noEpisode)
        const candidate: Candidate = { source: found.source, rules: found.rules, vodId: String(found.raw.vod_id ?? ''), lines, dubbed: false, weak: false }
        return { items: [candidate], single: found.item.type === 'movie', failed: false }
      }).finally(() => { if (this.catalogueFlights.get(id) === direct) this.catalogueFlights.delete(id) })
      this.catalogueFlights.set(id, direct)
      return direct
    }
    const inflight = this.catalogueFlights.get(id)
    if (inflight) return inflight

    const task = Promise.resolve().then(async (): Promise<Catalogue> => {
      let defaultRulesError: Error | undefined
      const defaultRules = pool.builtInEnabled ? this.sourceRules.load(retry).catch(error => {
        defaultRulesError = error instanceof Error ? error : new Error(extra.defaultSourcesUnavailable)
        return EMPTY_SOURCE_RULES
      }) : Promise.resolve(EMPTY_SOURCE_RULES)
      const item = await (this.subjectResolver ?? (id => this.douban.subject(id)))(id)
      const meta = this.douban.getMetadata(id)
      const single = item.type === 'movie'
      const hints: WorkHints = {
        single,
        aliases: meta?.aliases,
        totalEpisodes: meta?.totalEpisodes,
      }
      checkRoutePool(pool)
      const mixed = pool.builtInEnabled && pool.sources.length > 0
      const compareSource = (a: PlaySource, b: PlaySource) => this.scoreSource(b, mixed) - this.scoreSource(a, mixed)
      const rank = (items: Candidate[]) => items.sort((a, b) =>
        Number(a.weak) - Number(b.weak) || Number(a.dubbed) - Number(b.dubbed) || compareSource(a.source, b.source))
      const got: Candidate[] = []
      let first: Candidate[] | undefined
      let publish!: (result: CatalogueResult) => void
      const early = new Promise<CatalogueResult>(resolve => { publish = resolve })
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAnswer = (items: Candidate[]) => {
        if (first || !items.length) return
        got.push(...items)
        if (!got.some(candidate => !candidate.weak)) return
        timer ??= setTimeout(() => {
          first = rank(got)
          publish({ items: first, single, failed: false })
        }, CATALOGUE_GRACE_MS)
      }
      const custom = this.searchSources(enabledSources([], pool).sort(compareSource), EMPTY_SOURCE_RULES, item, hints, pool, onAnswer)
      const builtIn = defaultRules.then(rules => {
        this.rulesSnapshot = rules
        return this.searchSources(enabledSources(rules.sources).sort(compareSource), rules, item, hints, pool, onAnswer)
      })
      const complete = Promise.all([builtIn, custom]).then(groups => {
        checkRoutePool(pool)
        const items = groups.flatMap(group => group.items)
        return { items: first?.length === items.length ? first : rank(items), single,
          failed: groups.some(group => group.failed) || Boolean(defaultRulesError), defaultRulesError }
      }).finally(() => clearTimeout(timer))
      void complete.catch(() => {})
      const result = await Promise.race([early, complete])
      checkRoutePool(pool)
      const remember = (entry: Catalogue) => {
        const bytes = jsonBytes(entry.items.map(({ source, lines, vodId }) => [source.key, lines, vodId]))
        const ttl = entry.failed || (pool.builtInEnabled && this.sourceRules.usingFallback) ? 5_000 : entry.items.length ? CATALOGUE_TTL : 20_000
        this.catalogues.set(id, entry, bytes, ttl)
      }
      const catalogue: Catalogue = { ...result, ...(first ? { complete } : {}) }
      if (this.catalogueFlights.get(id) !== task) return catalogue
      remember(catalogue)
      for (const listener of this.catalogueListeners) listener(id)
      void catalogue.complete?.then(result => {
        if (pool.signal.aborted || this.catalogues.get(id) !== catalogue) return
        const changed = catalogue.items !== result.items || catalogue.failed !== result.failed
        remember(result)
        if (changed) for (const listener of this.catalogueListeners) listener(id)
      }, () => { if (this.catalogues.get(id) === catalogue) this.catalogues.delete(id) })
      return catalogue
    }).finally(() => {
      if (this.catalogueFlights.get(id) === task) this.catalogueFlights.delete(id)
    })

    this.catalogueFlights.set(id, task)
    return task
  }

  async availability(id: string, preferredEpisode?: number, episodeKey?: string): Promise<Availability> {
    const pool = await this.updateSourcePool()
    const catalogue = await this.catalogue(id, pool)
    checkRoutePool(pool)
    let result: CatalogueResult = catalogue
    let available = this.catalogueAvailability(result)
    if (catalogue.complete && (episodeKey ? !available.episodeKeys?.includes(episodeKey)
      : preferredEpisode !== undefined && episodeToPlay(available, preferredEpisode) !== preferredEpisode)) {
      result = await catalogue.complete
      checkRoutePool(pool)
      available = this.catalogueAvailability(result)
    }
    if (result.defaultRulesError && (!result.items.length || (preferredEpisode !== undefined || episodeKey !== undefined) &&
      !this.optionsForEpisode(result, preferredEpisode ?? 1, episodeKey).length)) throw result.defaultRulesError
    return available
  }

  private catalogueAvailability({ items: candidates, single }: CatalogueResult): Availability {
    if (single) return {}
    const allLines = candidates.flatMap(c => c.lines)
    const ref = referenceCatalogue(candidates)
    if (!ref) return {}
    const info = numbering(ref)
    if (numberedLine(ref)) {
      const numbers = new Set<number>()
      for (const line of allLines) {
        const counts = new Map<number, number>()
        for (const entry of line.episodes) {
          if (hasEpisodeNumber(entry, line.episodes.length)) counts.set(entry.number!, (counts.get(entry.number!) ?? 0) + 1)
        }
        for (const [number, count] of counts) if (count === 1) numbers.add(number)
      }
      const count = Math.max(0, ...numbers)
      if (count <= 1) return {}
      return {
        episodes: count,
        ...(numbers.size < count ? { episodeNumbers: [...numbers].sort((a, b) => a - b) } : {}),
      }
    }
    if (info.count <= 1) return { episodeKeys: positionalKeys(ref) }
    return {
      episodes: ref.episodes.length,
      ...(hasDistinctTitles(ref) ? { episodeTitles: ref.episodes.map(e => e.title) } : {}),
      episodeKeys: positionalKeys(ref),
    }
  }

  private optionsForEpisode({ items: candidates, single }: CatalogueResult, episode: number, episodeKey?: string, numbered = false): ResolvedOption[] {
    const allLines = candidates.flatMap(c => c.lines)
    let ref = referenceCatalogue(candidates)
    if (episodeKey) {
      const carries = (line: Line) => !numberedLine(line) && positionalKeys(line).includes(episodeKey)
      if (!ref || !carries(ref)) ref = allLines.find(carries)
      if (!ref) return []
    }
    let wantedRefEpisode: Episode | undefined
    if (ref && !numberedLine(ref)) wantedRefEpisode = ref.episodes[episodeKey ? positionalKeys(ref).indexOf(episodeKey) : episode - 1]
    const byNumber = numbered || (!episodeKey && matchesByNumber(ref, episode))

    const out: ResolvedOption[] = []
    const seenUrl = new Set<string>()
    for (const candidate of candidates) {
      for (const line of candidate.lines) {
        let match: Episode | undefined
        if (single) {
          match = episode === 1 ? line.episodes[0] : undefined
        } else if (byNumber) {
          match = uniqueNumberedEpisode(line, episode)
        } else if (ref && wantedRefEpisode) {
          if (!numberedLine(line)) {
            const key = episodeKey ?? positionalKeys(ref)[episode - 1]
            const index = key ? positionalKeys(line).indexOf(key) : -1
            match = line === ref ? wantedRefEpisode : line.episodes[index] ?? sameIssue(wantedRefEpisode, ref, line)
          }
          if (!match && hasEpisodeNumber(wantedRefEpisode, ref.episodes.length) &&
              uniqueNumberedEpisode(ref, wantedRefEpisode.number!) === wantedRefEpisode) {
            match = uniqueNumberedEpisode(line, wantedRefEpisode.number!)
          }
        }
        if (!match) continue
        const key = isCustomSource(candidate.source)
          ? JSON.stringify([candidate.source.key, match.url, match.routePlay?.flag])
          : match.url
        if (seenUrl.has(key)) continue
        seenUrl.add(key)
        out.push({
          source: candidate.source,
          rules: candidate.rules,
          episode: match,
          candidateId: isCustomSource(candidate.source) ? sha256Hex(key) : `${candidate.source.key}:${match.url}`,
        })
      }
    }
    return out
  }

  async sources(id: string, episode: number, episodeKey?: string): Promise<PlaySources> {
    const pool = await this.updateSourcePool()
    const catalogue = await this.catalogue(id, pool)
    let result: CatalogueResult = catalogue
    let options = this.optionsForEpisode(result, episode, episodeKey)
    if (!options.length && catalogue.complete) {
      result = await catalogue.complete
      options = this.optionsForEpisode(result, episode, episodeKey)
    }
    checkRoutePool(pool)
    if (!options.length && result.defaultRulesError) throw result.defaultRulesError
    // 线路这次答了多久，随条目一起带上去：观众用这个数字判断线路活没活、有没有这部片。
    const measured = new Map<string, number>()
    for (const candidate of result.items) {
      if (candidate.ms === undefined) continue
      const before = measured.get(candidate.source.key)
      if (before === undefined || candidate.ms < before) measured.set(candidate.source.key, candidate.ms)
    }
    const seen = new Set<string>()
    const list: PlaySources['list'] = []
    for (const opt of options) {
      if (seen.has(opt.source.key)) continue
      seen.add(opt.source.key)
      const ms = measured.get(opt.source.key)
      list.push({ key: opt.source.key, name: opt.source.name, ...(ms === undefined ? {} : { ms }) })
    }
    const selKey = selectionKey(id, episode, episodeKey)
    const selected = this.selectedSource.get(selKey)
    // Every enabled route, whether or not it carries this episode: the line picker must stay
    // reachable even when only one route can play it, or switching away strands the viewer.
    // Read from the snapshot the catalogue already loaded — awaiting the rules here would stall
    // behind whichever proxy call is in flight.
    const carrying = new Set(list.map(entry => entry.key))
    const all = this.rulesSnapshot
      ? enabledSources(this.rulesSnapshot.sources, pool).map(source => {
        const ms = measured.get(source.key)
        return { key: source.key, name: source.name, ...(ms === undefined ? {} : { ms }), carries: carrying.has(source.key) }
      })
      : list
    return { current: selected && seen.has(selected) ? selected : list[0]?.key, list, all }
  }

  private async prepareOption(opt: ResolvedOption, quality: Quality, pool: RoutePool, signal = pool.signal): Promise<PreparedOption> {
    const custom = isCustomSource(opt.source) ? opt.source : undefined
    const sourceFields = { sourceKey: opt.source.key, candidateId: opt.candidateId, builtIn: !custom }
    const resolved = custom ? await resolveCustomEpisode(custom, opt.episode, readRoute, signal, this.spiders) : undefined
    const target = resolved ?? opt.episode
    checkRoutePool(pool)
    const headers = resolved?.headers
    const nativeBase = resolved?.nativeMedia ? target.url : undefined
    const mediaAddress = (raw: string, base?: string) => nativeBase
      ? nativeMediaUrl(new URL(raw, base ?? nativeBase).href, nativeBase) : routeUrl(raw, base)
    const referer = headers?.referer ?? new URL(custom?.custom.type === 3 ? target.url : opt.source.api).origin + '/'
    const requestHeaders = { accept: PLAYBACK_HEADERS.Accept, 'user-agent': PLAYBACK_HEADERS['User-Agent'], referer, ...headers }
    const wrapMedia = (url: URL) => proxyMediaUrl(mediaAddress(url.href).href, referer, requestHeaders, nativeBase)
    if (target.format === 'mp4') {
      const url = wrapMedia(new URL(target.url))
      return {
        firstMedia: url,
        format: 'mp4',
        publish: async () => ({ ...sourceFields, url, format: 'mp4', quality, durationSource: 'missing' }),
      }
    }

    const readManifest = async (address: string, requestSignal = signal) => {
      const url = mediaAddress(address).href
      const res = await proxyFetch(url, {
        headers: requestHeaders,
        timeoutMs: 9000,
        signal: requestSignal,
        publicOnly: !nativeBase,
      })
      if (res.status < 200 || res.status >= 300 || !res.text.trimStart().startsWith('#EXTM3U')) throw new Error(extra.sourceUnavailable)
      return { text: res.text, url: mediaAddress(res.url || url) }
    }
    let manifest = await readManifest(target.url)
    let chosenQuality: Quality | undefined
    let qualities: Quality[] | undefined
    const masters: NonNullable<ReturnType<typeof selectedMaster>>[] = []

    for (let depth = 0; depth < 4; depth++) {
      const variants = manifestVariants(manifest.text, manifest.url)
      if (!variants.length) break
      if (depth === 3) throw new Error(extra.sourceUnavailable)
      const sorted = [...variants].sort((a, b) => {
        const ra = a.quality ? qualityRank[a.quality] : 0
        const rb = b.quality ? qualityRank[b.quality] : 0
        if (ra !== rb) return rb - ra
        return b.bandwidth - a.bandwidth
      })
      const availableQualities = [...new Set(sorted.map(v => v.quality).filter((q): q is Quality => Boolean(q)))]
      if (!qualities && availableQualities.length > 1) qualities = availableQualities
      const wantedRank = qualityRank[quality]
      const picked =
        sorted.find(v => v.quality && qualityRank[v.quality] <= wantedRank) ??
        sorted[sorted.length - 1] ??
        sorted[0]!
      chosenQuality = picked.quality ?? chosenQuality
      if (manifest.text.includes('#EXT-X-MEDIA:')) {
        const master = selectedMaster(manifest, picked)
        if (master) masters.push(master)
      }
      manifest = await readManifest(picked.url)
    }

    const filtered = filterPlaylist(manifest.text, manifest.url, opt.source, opt.rules, masters.length > 0)
    const meta = hlsPlaylistDuration(filtered.text)
    const rewriteMedia = (text: string, base: URL) => {
      if (/^\s*#EXT-X-STREAM-INF:/m.test(text)) throw new Error(extra.sourceUnavailable)
      return rewritePlaylist(text.replace(/^[\t ]*#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF|IMAGE-STREAM-INF|RENDITION-REPORT|CONTENT-STEERING|SESSION-DATA):[^\r\n]*/gm, ''),
        base, wrapMedia)
    }
    const rewritten = rewriteMedia(filtered.text, manifest.url)

    // The native hosts retain 32 playlists. Reserve one slot for the video and
    // one for each master before registering distinct alternate playlists.
    const tracks = new Map<string, Promise<{ text: string; local?: Promise<string> } | undefined>>()
    const readTrack = async (uri: string, base: URL, publishSignal: AbortSignal, optional: boolean) => {
      let address: string
      try { address = mediaAddress(uri, base.href).href } catch { return undefined }
      let task = tracks.get(address)
      if (!task && tracks.size + masters.length + 1 < 32) {
        const limit = optional ? deadline(publishSignal, OPTIONAL_TRACK_TIMEOUT_MS) : undefined
        task = readManifest(address, limit?.signal ?? publishSignal)
          .then(track => ({ text: rewriteMedia(track.text, track.url) }))
          .catch(() => undefined)
          .finally(() => limit?.dispose())
        tracks.set(address, task)
      }
      return task
    }
    const lines = rewritten.split(/\r?\n/).map(line => line.trim())
    const first = lines.findIndex(line => line && !line.startsWith('#'))
    if (first < 0) throw new Error(extra.sourceUnavailable)
    const tags = lines.slice(0, first)
    const duration = tags.find(line => line.startsWith('#EXTINF:'))?.slice(8).split(',')[0]
    const range = tags.find(line => line.startsWith('#EXT-X-BYTERANGE:'))
    const firstMediaLine = lines[first]!
    return {
      firstMedia: firstMediaLine,
      mediaRange: range ? hlsFirstByteRange(range.slice('#EXT-X-BYTERANGE:'.length)) : undefined,
      mediaSeconds: duration ? Number(duration) : undefined,
      format: 'hls',
      shown: chosenQuality,
      publish: async publishSignal => {
        const selected = await Promise.all(masters.map(async master => ({
          ...master,
          renditions: await Promise.all(master.renditions.map(async rendition => ({
            ...rendition,
            track: rendition.uri
              ? await readTrack(rendition.uri, master.base, publishSignal, rendition.type !== 'AUDIO' && rendition.type !== 'VIDEO')
              : undefined,
          }))),
        })))
        checkAbort(publishSignal)

        let localPlaylistUrl = await registerPlaylist(rewritten, publishSignal)
        for (const master of selected.reverse()) {
          const available = master.renditions.filter(rendition => !rendition.uri || rendition.track)
          for (const type of HLS_RENDITION_TYPES) {
            if (!master.renditions.some(rendition => rendition.type === type) || available.some(rendition => rendition.type === type)) continue
            if (type === 'AUDIO' || type === 'VIDEO') throw new Error(extra.sourceUnavailable)
            master.stream.delete(type)
          }
          if (!available.length) continue
          const trackLines = await Promise.all(available.map(async ({ attributes, track }) => {
            if (track) {
              track.local ??= registerPlaylist(track.text, publishSignal)
              attributes.set('URI', `"${await track.local}"`)
            }
            return hlsTag('MEDIA', attributes)
          }))
          const header = rewritePlaylist(master.headers.join('\n'), master.base, wrapMedia)
          localPlaylistUrl = await registerPlaylist(['#EXTM3U', header, ...trackLines, hlsTag('STREAM-INF', master.stream), localPlaylistUrl].join('\n'), publishSignal)
        }

        // 原生播放拿到的是这份注册过的列表，原地址只剩在这里：读数要量线路，不是量本机代理。
        rememberNetTarget(localPlaylistUrl, upstreamTarget(firstMediaLine))
        return {
          url: localPlaylistUrl,
          ...sourceFields,
          format: 'hls',
          quality: chosenQuality ?? quality,
          ...(qualities ? { qualities } : {}),
          duration: meta.duration,
          durationSource: meta.duration !== undefined ? 'hls-extinf' : 'missing',
          manifestFingerprint: meta.fingerprint,
          ...hlsChapters(filtered.text),
        }
      },
    }
  }

  private recordResult(sourceKey: string, ok: boolean): void {
    const stat = this.sourceStats.get(sourceKey) ?? { ok: 0, fail: 0, play: 0, stall: 0 }
    if (ok) stat.ok++
    else stat.fail++
    this.sourceStats.set(sourceKey, stat)
  }

  private publishOption(option: PreparedOption, signal: AbortSignal): Promise<Playback> {
    if (option.format !== 'hls') return option.publish(signal)
    // Native playlist stores are bounded. Keep each batch contiguous so its
    // master cannot point to renditions evicted by another batch.
    const task = this.playlistPublishes.then(async () => {
      checkAbort(signal)
      const revision = ++this.playlistRevision
      const playback = await option.publish(signal)
      this.registeredAt.set(playback, revision)
      return playback
    })
    this.playlistPublishes = task.then(() => {}, () => {})
    return consume(task, signal)
  }

  private async probeStartup(options: ResolvedOption[], quality: Quality, pool: RoutePool, signal: AbortSignal): Promise<Playback | undefined> {
    const budget = deadline(signal, options.some(option => needsNativePlugin(option.source)) ? NATIVE_STARTUP_PROBE_MS : STARTUP_PROBE_MS)
    let betterPicture: ReturnType<typeof setTimeout> | undefined
    let signalReady: (() => void) | undefined
    const ready: Array<{ source: PlaySource; prepared: PreparedOption; score: DeliveryScore; elapsed: number }> = []
    const enough = Math.min(qualityRank[quality], qualityRank['1080P'])
    const probes = runPool(options, 3, async candidate => {
      const attempt = deadline(budget.signal, candidateProbeMs(candidate.source))
      const started = performance.now()
      try {
        const prepared = await this.prepareOption(candidate, quality, pool, attempt.signal)
        const margin = await probeMedia(prepared, attempt.signal)
        checkAbort(attempt.signal)
        const picture = prepared.shown ? Math.min(qualityRank[prepared.shown], enough) : 1.5
        ready.push({ source: candidate.source, prepared, score: { picture, margin }, elapsed: performance.now() - started })
        signalReady?.()
      } catch {
        if (!budget.signal.aborted) this.recordResult(candidate.source.key, false)
      } finally {
        attempt.dispose()
      }
    }, budget.signal)
    const waitForReady = () => Promise.race([new Promise<void>(resolve => { signalReady = resolve }), probes])
    try {
      await consume(waitForReady(), budget.signal)
      if (ready.length && !ready.some(({ score }) => score.picture >= enough && (score.margin ?? 0) >= PLAYBACK_HEADROOM)) {
        const grace = new Promise<void>(resolve => { betterPicture = setTimeout(resolve, STARTUP_PICTURE_WAIT_MS) })
        await consume(Promise.race([grace, probes]), budget.signal)
      }
      let lastError: unknown
      while (ready.length) {
        checkRoutePool(pool)
        ready.sort((a, b) => compareDelivery(b.score, a.score) || a.elapsed - b.elapsed)
        const { source, prepared } = ready.shift()!
        try {
          const playback = await this.publishOption(prepared, budget.signal)
          checkRoutePool(pool)
          this.recordResult(source.key, true)
          return playback
        } catch (error) {
          checkRoutePool(pool)
          this.recordResult(source.key, false)
          lastError = error
        }
        if (!ready.length) await consume(waitForReady(), budget.signal)
      }
      checkRoutePool(pool)
      if (lastError) throw lastError
      return undefined
    } finally {
      budget.dispose()
      clearTimeout(betterPicture)
    }
  }

  async playback(id: string, episode: number, quality: Quality = '1080P', episodeKey?: string): Promise<Playback> {
    return this.selectEpisode(id, episode, { quality, episodeKey })
  }

  async retryPlayback(id: string, episode: number, quality: Quality = '1080P'): Promise<Playback> {
    return this.selectEpisode(id, episode, { quality, retry: true, userRetry: true })
  }

  async playbackFrom(id: string, episode: number, source: string, quality: Quality = '1080P'): Promise<Playback> {
    return this.selectEpisode(id, episode, { quality, from: source })
  }

  private async selectEpisode(
    id: string, episode: number, options: ResolveOptions,
  ): Promise<Playback> {
    const { selectionId, ...playback } = await this.prepareSwitch(id, episode, options)
    await this.acceptSwitch(id, episode, selectionId, options.episodeKey)
    return playback
  }

  async prepareSwitch(
    id: string,
    episode: number,
    options: ResolveOptions,
  ): Promise<Playback & { selectionId: number }> {
    const pool = await this.updateSourcePool()
    const selectionId = this.nextSelectionId++
    const key = selectionKey(id, episode, options.episodeKey)
    this.pendingSelections.delete(key)
    this.pendingSelections.set(key, { id: selectionId, sourceKey: undefined })
    while (this.pendingSelections.size > 512) this.pendingSelections.delete(this.pendingSelections.keys().next().value!)
    try {
      const result = await this.resolveCachedEpisode(id, episode, options, pool)
      checkRoutePool(pool)
      const current = this.pendingSelections.get(key)
      if (current?.id === selectionId) current.sourceKey = result.sourceKey
      return { ...result, selectionId }
    } catch (error) {
      if (this.pendingSelections.get(key)?.id === selectionId) this.pendingSelections.delete(key)
      throw error
    }
  }

  async acceptSwitch(id: string, episode: number, selectionId: number, episodeKey?: string): Promise<boolean> {
    await this.updateSourcePool()
    const key = selectionKey(id, episode, episodeKey)
    const pending = this.pendingSelections.get(key)
    if (pending?.id !== selectionId || !pending.sourceKey) return false
    this.pendingSelections.delete(key)
    this.selectedSource.set(key, pending.sourceKey, jsonBytes([key, pending.sourceKey]))
    return true
  }

  private resolveCachedEpisode(id: string, episode: number, options: ResolveOptions, pool: RoutePool): Promise<Playback> {
    const key = JSON.stringify([id, options.episodeKey ?? episode, options.quality])
    if (options.from || options.retry || options.failedCandidates?.length) {
      this.playbacks.delete(key)
      this.playbackFlights.delete(key)
      return this.resolveEpisode(id, episode, options, pool)
    }
    const cached = this.playbacks.get(key)
    if (cached && (cached.playlistRevision === undefined || cached.playlistRevision === this.playlistRevision)) {
      return Promise.resolve(cached.playback)
    }
    const pending = this.playbackFlights.get(key)
    if (pending) return pending
    const task = this.resolveEpisode(id, episode, options, pool).then(playback => {
      if (this.playbackFlights.get(key) === task && !pool.signal.aborted) {
        const playlistRevision = this.registeredAt.get(playback)
        this.playbacks.set(key, { playback, playlistRevision }, jsonBytes([key, playback]), PLAYBACK_TTL)
      }
      return playback
    }).finally(() => { if (this.playbackFlights.get(key) === task) this.playbackFlights.delete(key) })
    this.playbackFlights.set(key, task)
    return task
  }

  private async resolveEpisode(id: string, episode: number, options: ResolveOptions, pool: RoutePool): Promise<Playback> {
    const catalogue = await this.catalogue(id, pool, options.userRetry)
    checkRoutePool(pool)
    const { from, quality } = options
    const initialItems = catalogue.items
    const complete = catalogue.complete
    const reference = referenceCatalogue(initialItems)
    const numbered = !options.episodeKey && matchesByNumber(reference, episode)
    const episodeKey = options.episodeKey ?? (reference && !numbered ? positionalKeys(reference)[episode - 1] : undefined)
    const forEpisode = (result: CatalogueResult) => this.optionsForEpisode(result, episode, episodeKey, numbered)
      .filter(option => !from || option.source.key === from)
    const failed = new Set(options.failedCandidates ?? [])
    const tried = new Set<string>()
    const probe = !from && getNativeConfigSync().token
    const budget = deadline(pool.signal, pool.sources.some(needsNativePlugin) ? NATIVE_STARTUP_PROBE_MS : STARTUP_PROBE_MS)

    let lastError: unknown
    const tryOptions = async (list: ResolvedOption[]) => {
      const eligible = list.filter(opt => !tried.has(opt.candidateId) && (from || !failed.has(opt.candidateId)))
      if (!eligible.length) return
      if (probe) {
        for (const opt of eligible) tried.add(opt.candidateId)
        try { return await this.probeStartup(eligible, quality, pool, budget.signal) }
        catch (error) {
          checkRoutePool(pool)
          if (!budget.signal.aborted) lastError = error
        }
        return
      }
      for (const opt of eligible) {
        if (budget.signal.aborted) break
        tried.add(opt.candidateId)
        const attempt = deadline(budget.signal, candidateProbeMs(opt.source))
        try {
          const prepared = await this.prepareOption(opt, quality, pool, attempt.signal)
          const playback = await this.publishOption(prepared, attempt.signal)
          checkRoutePool(pool)
          this.recordResult(opt.source.key, true)
          return playback
        } catch (error) {
          checkRoutePool(pool)
          this.recordResult(opt.source.key, false)
          if (!attempt.signal.aborted) lastError = error
        } finally {
          attempt.dispose()
        }
      }
    }

    try {
      let result: CatalogueResult = catalogue
      let list = forEpisode(result)
      const early = await tryOptions(list)
      if (early) return early
      if (complete && !budget.signal.aborted) {
        result = await consume(complete, budget.signal)
        checkRoutePool(pool)
        if (result.items !== initialItems) {
          list = forEpisode(result)
          const late = await tryOptions(list)
          if (late) return late
        }
      }
      checkRoutePool(pool)
      if (!tried.size) {
        if (list.length) throw new Error(extra.linesExhausted)
        if (result.defaultRulesError && (!from || !pool.sources.some(source => source.key === from))) throw result.defaultRulesError
        // A source that could not be reached says nothing about whether the work exists.
        if (!result.items.length) throw new Error(result.failed ? extra.sourcesUnreachable : extra.sourceUnavailable)
        throw new Error(extra.noEpisode)
      }
      if (!from && tried.size && pool.sources.some(needsNativePlugin)) {
        throw new Error('TVBox 插件尚未返回可播放的媒体，请稍后重试')
      }
      throw lastError instanceof Error ? lastError : new Error(extra.sourceUnavailable)
    } catch (error) {
      checkRoutePool(pool)
      if (budget.signal.aborted) {
        throw new Error(pool.sources.some(needsNativePlugin) ? 'TVBox 插件响应超时，请稍后重试' : extra.sourceUnavailable)
      }
      throw error
    } finally {
      budget.dispose()
    }
  }

  async align(input: AlignInput): Promise<AlignmentResult> {
    const rules = await this.playbackRules()
    return align({ ...input, history: { sourceSamples: [], workRatios: [] } }, { config: rules.alignment })
  }

  async health(): Promise<SourceHealthSnapshot> {
    const rules = await this.playbackRules()
    const globals: SourceHealthGlobalView[] = []
    for (const [sourceKey, stat] of this.sourceStats.entries()) {
      const total = stat.ok + stat.fail
      const score = total > 0 ? Math.round((stat.ok / total) * 100) / 100 : 0.5
      globals.push({
        sourceKey,
        score,
        cooled: false,
        success: stat.ok,
        failure: { catalogue: 0, probe: stat.fail, firstSegment: 0, stall: 0, alignment: 0 },
        playSeconds: stat.play,
        stallSeconds: stat.stall,
        startupMedian: null,
        shownQuality: null,
        lastFailureKind: stat.fail > 0 ? 'probe' : null,
      })
    }
    return {
      generatedAt: Date.now(),
      config: {
        basisVersion: rules.alignment.basisVersion,
        decayVersion: '1',
        maxSwitchesPerEpisode: rules.budget.maxSwitchesPerEpisode,
        minIntervalSec: rules.budget.minIntervalSec,
        failedSourceCooldownSec: rules.budget.failedSourceCooldownSec,
      },
      globals,
      works: [],
    }
  }

  async observe(sourceKey: string, playSeconds: number, stallSeconds: number): Promise<void> {
    const stat = this.sourceStats.get(sourceKey) ?? { ok: 0, fail: 0, play: 0, stall: 0 }
    stat.play += Math.max(0, playSeconds)
    stat.stall += Math.max(0, stallSeconds)
    this.sourceStats.set(sourceKey, stat)
  }
}
