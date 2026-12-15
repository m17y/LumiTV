import { createHash } from 'node:crypto'
import type { MediaItem, MediaType, Playback, Quality } from '../../contract/types'
import type { Availability, PlaySources } from '../../shared/api'
import { episodeToPlay } from '../../contract/rules'
import { getText, openPublic, readLimited, unreachableHere, WorkLimiter } from './network'
import { byteRangeChunks, MediaProxy } from './proxy'
import { clearHead, pictureOf } from './picture'
import { isMp4Head } from './media-head'
import { filterPlaylist } from './filter'
import { hlsDuration, mp4Duration } from './duration'
import type { PlaySource, SourceRules } from '../../shared/playback-rules'
import { EMPTY_SOURCE_RULES } from '../../shared/source-rules'
import { extra } from '../../copy.extra'
import { adultShelf } from '../adult'
import { REGIONS, REGION_GROUPS } from '../data/taxonomy'
import { compareDelivery, compareSourceOrder, playbackMargin, PLAYBACK_HEADROOM, type DeliveryScore, type SourceOrderScore } from './delivery'
import { compareHealthRank } from '../health/rank'
import { hlsChapters } from '../../shared/playback-chapters'
import { hlsAttributes, hlsRangeOffset, requiredAudioPlaylist } from '../../shared/hls'
import { mp4Chapters } from './chapters'
import type { SourceHealthStore } from '../health/store'
import { customLines, needsCustomDetail, readCustomCatalogue, readCustomDetail, resolveCustomEpisode } from '../../shared/custom-catalogue'
import { checkRoutePool, customMediaScope, enabledSources, isCustomSource, type CustomRoutes, type RoutePool } from '../../shared/custom-routes'
import { readRoute } from './custom-routes'
import type { LocalSpiders } from '../../shared/local-spiders'
import { parseSourceItemId, sourceSearchItem, type SourceSearchGroup, type SourceSearchResult } from '../../shared/source-search'

interface RawVod { vod_id?: string | number; vod_name?: string; vod_year?: string | number; type_name?: string; vod_area?: string; vod_play_from?: string; vod_play_url?: string }
export interface Episode { title: string; url: string; format: 'hls' | 'mp4'; number?: number; routePlay?: { flag: string; entry: string } }
export interface Line { name: string; episodes: Episode[] }
interface Candidate {
  source: PlaySource; rules: SourceRules; vodId: string; lines: Line[]; dubbed: boolean
  /** How long this route took to answer for this work, in ms. */
  ms?: number
  /** Identified on weaker evidence than title, year and category together. */
  weak: boolean
  /** Set when the record is the whole serial: how many episodes of it are this work. */
  run?: number
}
/** What the metadata source knows about a work beyond its card. */
export interface WorkHints {
  /** A one-part work (a film); its alternative cuts and dubs are not episodes. */
  single?: boolean
  /** Other names the metadata source lists for the work. */
  aliases?: string[]
  /** How many episodes the metadata source says the work has. */
  totalEpisodes?: number
}
interface Cached<T> { value: T; expires: number }
interface CatalogueResult { items: Candidate[]; defaultRulesError?: Error }
interface Catalogue extends CatalogueResult { complete?: Promise<CatalogueResult> }
/** An episode reached on a source: see `probe`. */
interface Reached { playback: Playback; whole: Promise<void>; shown?: Quality; margin(): number | undefined; /** Bytes of the first segment so far. */ received(): number }
/** How long a source has to answer with the first bytes of an episode. */
const REACH_MS = 10_000
/** How long the first segment may take in all; it keeps downloading for the player after the choice. */
const FIRST_SEGMENT_MS = 25_000
/**
 * How long the first source to answer is held back for one that delivers a whole first segment.
 * The first bytes say a source is up; a whole segment says it is fast enough to watch.
 */
const FIRST_SEGMENT_GRACE_MS = 3_000
/**
 * How long a source whose picture is smaller than asked for is held back, once its first
 * segment is in, for one that shows a better picture. Sources differ by work: the one that is
 * 1080p for most titles carries a cinema recording of another (measured 2026-11-17).
 */
const BETTER_PICTURE_MS = 1_500
/**
 * How long a source holds one of the three places without delivering its first segment. A
 * segment is a megabyte or two: from a provider that suits the viewer's network it is in within
 * a second (measured 2026-11-17 from mainland China: 0.3 to 1.9 s).
 */
const TURN_MS = 2_500
/** How many sources may be downloading a first segment at once, the slow ones included. */
const LIVE_MAX = 8
/** How long a source that failed or was slow is asked after the others. */
const SET_BACK_MS = 10 * 60_000
/** How much of a first segment is read looking for the size of its picture; it sat in the first kilobyte of every one captured. */
const PICTURE_BYTES = 64 * 1024
/** How long a choice of source for an episode is reused: the detail page and the previous episode ask ahead. */
const RESOLVED_MS = 3 * 60_000
/** Failures that say nothing about the source carrying the episode: worth one more attempt. */
const TRANSIENT = /网络请求失败|请求已取消|片源响应超时|（5\d\d）|媒体分片不完整|媒体分片为空/
/** How long a source may keep failing before a search stops waiting on it for a verdict. */
const SOURCE_GONE_AFTER = 2 * 60000
// Leave capacity for the last fallback source even when several catalogues are slow.
const CATALOGUE_CONCURRENCY = 12
/**
 * How many result pages of one catalogue are searched. Apple CMS sorts by heat and time, so the
 * wanted work often sits behind the same-name spin-offs: 《狂飙》 is on page 2 of 360zy, page 3 of
 * guangsu and wujin and page 4 of hongniu, while page 1 only holds the spin-offs.
 */
const CATALOGUE_MAX_PAGES = 3
const SEARCH_GRACE_MS = 1_200
const catalogueLifetime = ({ items, defaultRulesError }: CatalogueResult) => defaultRulesError ? 5_000 : items.length ? 5 * 60_000 : 20_000

interface ResolveOptions {
  episodeKey?: string
  userRetry?: boolean
  /** Line addresses the player has already handed to its decoder and seen fail for this episode. */
  failedCandidates?: readonly string[]
}

interface ServiceOptions {
  proxy: MediaProxy
  rules?: SourceRules
  loadDefaultRules?: () => Promise<SourceRules>
  requeryDelayMs?: number
  searchGraceMs?: number
  searchTimeoutMs?: number
  firstSegmentGraceMs?: number
  betterPictureMs?: number
  turnMs?: number
  onSourceFailure?: (source: string, reason: string, ms: number) => void
  onCatalogueUpdate?: (id: string) => void
  health?: SourceHealthStore
  routes?: CustomRoutes
  spiders?: LocalSpiders
  /** 片源海报要过图片中继，源站图片不在豆瓣白名单里。 */
  artwork?: (url: string) => string | null
}

const LANGUAGE = /(?:国语版?|普通话版?|粤语版?|英语版?|日语版?|韩语版?|泰语版?|中字|双语|高清|完整版|未删减版)$/
const CJK_DIGIT: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
function ordinal(raw: string): number | undefined {
  if (/^\d{1,3}$/.test(raw)) return Number(raw)
  const match = /^(?:([一二两三四五六七八九])?十)?([一二两三四五六七八九])?$/.exec(raw)
  if (!match || !raw) return undefined
  const tens = raw.includes('十') ? (match[1] ? CJK_DIGIT[match[1]]! : 1) * 10 : 0
  return tens + (match[2] ? CJK_DIGIT[match[2]]! : 0) || undefined
}
/** Zero-width and direction marks: Douban titles sometimes end in one, and no catalogue stores it. */
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g
const squash = (raw: string) => raw.normalize('NFKC').toLowerCase().replace(INVISIBLE, '').replace(/[\s·・:：!！?？,，。.'"“”‘’《》【】\[\]（）()_\-—~△]/g, '')

export function normalizedTitle(raw: string): string { return squash(raw).replace(LANGUAGE, '') }

export interface TitleKey { base: string; season: number; dubbed: boolean }
/**
 * Identity of a title as catalogues write it. "X 第二季", "X第2季" and "X2" are the
 * same work; a first season is commonly written without any season marker.
 */
export function titleKey(raw: string): TitleKey {
  const flat = squash(raw)
  const plain = flat.replace(LANGUAGE, '')
  const season = /^(.+?)第([一二两三四五六七八九十\d]{1,3})季$/.exec(plain) ?? /^(.+?)season(\d{1,2})$/.exec(plain) ?? /^(.*\D)(\d{1,2})$/.exec(plain)
  const number = season ? ordinal(season[2]!) : undefined
  return season && number ? { base: season[1]!, season: number, dubbed: plain !== flat } : { base: plain, season: 1, dubbed: plain !== flat }
}

export function classifySourceType(raw: string): MediaType | undefined {
  if (/动漫|动画/.test(raw)) return 'anime'
  if (/纪录|记录/.test(raw)) return 'doc'
  if (/综艺|晚会|脱口秀|真人秀/.test(raw)) return 'variety'
  // Film categories are written "剧情片", "喜剧片": test the film suffix before "剧".
  if (/片$|电影/.test(raw)) return 'movie'
  if (/剧$|剧集|电视|连续剧|短剧/.test(raw)) return 'tv'
  return undefined
}

export interface EpisodeRange { name: string; first: number; last: number }
/**
 * Douban files each run of a long serial as a subject of its own and says which run in an
 * alias: "凡人修仙传 第177-228集", "吞噬星空131-156集", "仙逆 第077-128集". Play sources keep one
 * record for the whole serial, numbered from its first episode.
 */
export function episodeRange(alias: string): EpisodeRange | undefined {
  const match = /^(.+?)\s*第?\s*(\d{1,4})\s*[-—~至]\s*(\d{1,4})\s*[集话]$/.exec(alias.normalize('NFKC').trim())
  if (!match || match[1] === '第') return undefined
  const first = Number(match[2]), last = Number(match[3])
  return first >= 1 && last >= first ? { name: match[1]!.trim(), first, last } : undefined
}

/**
 * The episodes of a serial's line that belong to `range`, numbered from 1.
 * Catalogues file a few extras with a long serial ("90分钟结局", "第240集上", "导演剪辑版");
 * those say nothing about the entries that do carry a number, so they are skipped rather than
 * making the whole line unusable. A number listed twice is ambiguous and left out. A list
 * that is mostly something other than numbered episodes does not say which episode is which.
 */
export function runOf(line: Line, range: EpisodeRange): Line | undefined {
  const numbered = line.episodes.filter(episode => episode.number != null && episode.number >= 1)
  if (numbered.length < line.episodes.length * 0.9 || !numbered.length) return undefined
  if (Math.max(...numbered.map(episode => episode.number!)) > line.episodes.length * 3 + 10) return undefined
  const times = new Map<number, number>()
  for (const episode of numbered) times.set(episode.number!, (times.get(episode.number!) ?? 0) + 1)
  const episodes = numbered.filter(episode => times.get(episode.number!) === 1 && episode.number! >= range.first && episode.number! <= range.last)
    .map(episode => ({ ...episode, number: episode.number! - range.first + 1 }))
  return episodes.length ? { name: line.name, episodes } : undefined
}

const NOT_FEATURE = /预告|解说|花絮|幕后|速看|精彩片段/
const COUNTRY_NAMES = new Set(REGIONS.tv.filter(value => !REGION_GROUPS.includes(value)))
const COUNTRY_ALIASES: Record<string, string> = { 大陆: '中国大陆', 内地: '中国大陆', 中国: '中国大陆', 香港: '中国香港', 台湾: '中国台湾' }
function countries(raw: string | undefined): string[] {
  return (typeof raw === 'string' ? raw : '').normalize('NFKC').split(/[\s/,，、;；|]+/).map(value => COUNTRY_ALIASES[value] ?? value).filter(value => COUNTRY_NAMES.has(value))
}
/** Douban marks regional titles: "刺激1995(台)". */
const REGION_NOTE = /\s*[（(][^（()）]{1,8}[)）]$/
export interface RecordMatch {
  /** The record is the whole serial; the work is this run of its episodes. */
  range?: EpisodeRange
  /**
   * Weaker evidence than title, year and category together: the record is filed under an alias,
   * or its year is one off (Douban dates a work by its first screening, catalogues by its release).
   */
  weak?: boolean
}
/**
 * Whether a source record is the work, and which part of the record. A record is accepted by
 * its name together with its year and category; a name alone is never enough.
 */
export function matchRecord(item: MediaItem, raw: RawVod, hints: WorkHints = {}): RecordMatch | undefined {
  if (!raw.vod_name || NOT_FEATURE.test(raw.vod_name) || NOT_FEATURE.test(String(raw.type_name ?? '')) || adultShelf(String(raw.type_name ?? ''))) return undefined
  const year = Number.parseInt(String(raw.vod_year ?? ''), 10)
  const type = classifySourceType(String(raw.type_name ?? ''))
  const wantedCountries = countries(item.region), sourceCountries = countries(raw.vod_area)
  // Catalogue release years can be wrong: explicit production-country conflicts still identify a different adaptation.
  if (wantedCountries.length && sourceCountries.length && !wantedCountries.some(value => sourceCountries.includes(value))) return undefined
  const plain = squash(raw.vod_name).replace(LANGUAGE, '')
  // Catalogues disambiguate remakes by appending the release year to the name.
  const keys = [raw.vod_name, ...(year > 1800 && plain.endsWith(String(year)) ? [plain.slice(0, -4)] : [])].map(titleKey).filter(key => key.base)
  const named = (title: string) => { const wanted = titleKey(title); return keys.some(key => key.base === wanted.base && key.season === wanted.season) }
  const aliases = hints.aliases ?? []

  const range = aliases.flatMap(alias => episodeRange(alias) ?? []).find(value => named(value.name))
  // A serial is the same kind of work as its runs and began no later than they did; a run that
  // opens the serial began in the same year.
  if (range && type === item.type && !(item.year && year && (range.first === 1 ? year !== item.year : year > item.year))) {
    // The alias places the run; aliases and episode counts both lag when a run is extended, so the longer one is taken.
    const last = Math.max(range.last, hints.totalEpisodes ? range.first + hints.totalEpisodes - 1 : 0)
    return { range: { ...range, last } }
  }

  if (named(item.title)) {
    if (item.year && year && item.year !== year) return Math.abs(item.year - year) === 1 && type === item.type ? { weak: true } : undefined
    if (type && type !== item.type) {
      // Catalogues file non-fiction inconsistently (a documentary under 综艺, 剧 or 片). With the
      // exact title and release year both confirmed, those shelves name the same work.
      const sameYear = Boolean(item.year && year && item.year === year)
      const shelves: Partial<Record<MediaType, MediaType[]>> = { doc: ['variety', 'tv', 'movie'], variety: ['doc'] }
      if (!sameYear || !shelves[item.type]?.includes(type)) return undefined
    }
    // Ambiguous same-name records without identifying year/type are not safe automatic choices.
    if (!type && !year) return undefined
    return {}
  }

  // An alias is a weaker name than the title, so both the year and the category must confirm it.
  const alias = aliases.some(value => !episodeRange(value) && named(value.replace(REGION_NOTE, '')))
  return alias && item.year && item.year === year && type === item.type ? { weak: true } : undefined
}
export function matchesItem(item: MediaItem, raw: RawVod, hints?: WorkHints): boolean { return Boolean(matchRecord(item, raw, hints)) }

/** Search terms from most to least inclusive; maccms `wd` is a contiguous substring match. */
export function searchTerms(title: string): string[] {
  // Kept verbatim (no width folding): catalogues store the original punctuation.
  const whole = title.replace(INVISIBLE, '').trim()
  const seasonless = whole.replace(/\s*(?:第[一二两三四五六七八九十\d]{1,3}季|season\s*\d{1,2}|(?<=\D)\d{1,2})$/i, '').trim()
  const chunks = seasonless.split(/[\s·・:：!！?？,，。'"“”‘’《》【】\[\]（）()_\-—~△]+/).filter(Boolean)
  const longest = chunks.reduce((best, chunk) => chunk.length > best.length ? chunk : best, '')
  const distinctive = /[\u3400-\u9fff]/.test(longest) ? longest.length >= 2 : longest.length >= 4
  return [...new Set([...(distinctive ? [longest] : []), seasonless, whole].filter(Boolean))]
}

/** Terms for a work: its title first, then the serial its run belongs to, then two of its Chinese aliases. */
export function workTerms(title: string, aliases: string[] = []): string[] {
  const serials = aliases.flatMap(alias => episodeRange(alias)?.name ?? [])
  const others = aliases.filter(alias => !episodeRange(alias) && /[\u3400-\u9fff]/.test(alias)).map(alias => alias.replace(REGION_NOTE, '')).slice(0, 2)
  return [...new Set([...searchTerms(title), ...serials.flatMap(searchTerms), ...others.map(alias => searchTerms(alias)[0]!).filter(Boolean)])]
}

// A short catalogue can contain just the latest explicitly numbered episodes.
// Bare large numbers and dated variety labels still use the provider's ordering.
function hasEpisodeNumber(episode: Episode, entries: number) {
  const n = episode.number
  return n != null && n >= 1 && n <= 10000 && (n <= entries * 3 + 10 ||
    /^(?:(?:第)?\d+(?:集|话|回)(?:已?完结|大结局|完)?|(?:EP|E)\d+)$/i.test(episode.title))
}

export function parseLines(from: string, value: string): Line[] {
  const names = from.split('$$$')
  return value.split('$$$').flatMap((blob, index) => {
    const name = names[index] ?? `线路 ${index + 1}`
    if (/yun/i.test(name)) return []
    const episodes: Episode[] = []
    for (const entry of blob.split('#')) {
      const separator = entry.indexOf('$')
      const title = separator >= 0 ? entry.slice(0, separator).trim() : ''
      const raw = (separator >= 0 ? entry.slice(separator + 1) : entry).trim().replaceAll('&amp;', '&')
      let url: URL
      try { url = new URL(raw.startsWith('//') ? `https:${raw}` : raw) } catch { continue }
      if (!['https:', 'http:'].includes(url.protocol)) continue
      const format = /\.m3u8$/i.test(url.pathname) ? 'hls' : /\.mp4$/i.test(url.pathname) ? 'mp4' : undefined
      if (!format) continue
      if (title && /预告|花絮|特辑|解说|彩蛋|幕后|速看|速读|\d+\s*分钟看完|品[《〈]|剧情梗概|整体评价|有声(?:书|小说)|影评|书评|精彩片段/.test(title)) continue
      // "第40集完结" and "第30集已完结" are episodes 40 and 30; "第240集上" is half of one and stays unnumbered.
      const numberMatch = /^(?:第)?0*(\d+)(?:集|期|话|回)?(?:已?完结|大结局|完)?$/.exec(title) ?? /^(?:EP|E)0*(\d+)$/i.exec(title)
      episodes.push({ title, url: url.href, format, ...(numberMatch ? { number: Number(numberMatch[1]) } : {}) })
    }
    if (!episodes.length) return []
    const numbered = episodes.every(episode => hasEpisodeNumber(episode, episodes.length))
    if (!numbered) return [{ name, episodes }]
    // A catalogue can merge mirror addresses into one list. Each mirror remains a fallback for the same numbered episode.
    const mirrors: Array<Map<number, Episode>> = []
    const seen = new Set<string>()
    for (const episode of episodes) {
      const key = episode.number + ':' + episode.url
      if (seen.has(key)) continue
      seen.add(key)
      const mirror = mirrors.find(line => !line.has(episode.number!))
      if (mirror) mirror.set(episode.number!, episode)
      else mirrors.push(new Map([[episode.number!, episode]]))
    }
    return mirrors.map(mirror => ({ name, episodes: [...mirror.values()] }))
  })
}

const COUNTER = /^(?:第)?\d{1,4}(?:集|期|话|回)?$|^(?:EP|E)\d+$/i
/**
 * Episode number → entry. Titles are trusted as numbers only when every entry is
 * numbered, unique and in a plausible range; dated variety issues ("20241019"),
 * mixed lists and unnamed entries are addressed by position instead.
 * `titled` marks a positional list whose every entry has a name of its own (dated issues,
 * named parts): such a list says what each position is. One that mixes counters with other
 * entries ("第12集", "特别篇01") is only an order.
 */
const numberingCache = new WeakMap<Line, { byNumber: Map<number, Episode>; numeric: boolean; titled: boolean; count: number }>()
export function numbering(line: Line) {
  const cached = numberingCache.get(line)
  if (cached) return cached
  const numbers = line.episodes.map(e => e.number)
  const numeric = line.episodes.every(e => hasEpisodeNumber(e, numbers.length)) && new Set(numbers).size === numbers.length
  const byNumber = new Map(line.episodes.map((episode, index) => [numeric ? episode.number! : index + 1, episode]))
  const titles = line.episodes.map(e => e.title)
  const titled = !numeric && new Set(titles).size === titles.length && titles.every(title => title && !COUNTER.test(title))
  const result = { byNumber, numeric, titled, count: Math.max(0, ...byNumber.keys()) }
  numberingCache.set(line, result)
  return result
}

interface Issue { date?: string; rest: string }
const issueCache = new WeakMap<Line, Issue[]>()
/** What an issue of a show is called once the decoration is off: "第20251025期上" and "20251025(上)" are both 20251025 + 上. */
export function issueKey(title: string): Issue {
  const bare = title.replace(/[\s()（）[\]【】\-_.·:：]/g, '')
  const date = /(?:^|\D)(20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))(?!\d)/.exec(bare)?.[1]
  return date ? { date, rest: bare.replace(date, '').replace(/^第?期/, '') } : { rest: bare }
}
function issues(line: Line): Issue[] {
  let known = issueCache.get(line)
  if (!known) { known = line.episodes.map(episode => issueKey(episode.title)); issueCache.set(line, known) }
  return known
}

const keyCache = new WeakMap<Line, string[]>()
export function positionalKeys(line: Line): string[] {
  const cached = keyCache.get(line)
  if (cached) return cached
  const labels = issues(line).map(({ date, rest }) => date || rest ? (date ?? '') + ':' + rest : '')
  const seen = new Set<string>(), duplicates = new Set<string>()
  for (const label of labels) { if (seen.has(label)) duplicates.add(label); seen.add(label) }
  const keys = line.episodes.map((entry, index) => {
    const label = labels[index]
    const identity = label && !duplicates.has(label) ? 'title:' + label : 'media:' + entry.url
    return createHash('sha256').update(identity).digest('hex')
  })
  keyCache.set(line, keys)
  return keys
}
/**
 * The entry of another positional line that is the same issue as `wanted` of the reference line.
 * Sources spell issues differently and list them in different orders, so position says nothing.
 * Two entries are the same issue only when what identifies them occurs once in each list:
 * the same date and name; the same date where one name contains the other ("送机篇", "送机篇第1期",
 * or no name at all); or the same name where only one of the lists dates its issues.
 * Anything ambiguous is no match: playing another issue is worse than trying one source fewer.
 */
export function sameIssue(wanted: Episode, reference: Line, other: Line): Episode | undefined {
  const index = reference.episodes.indexOf(wanted)
  if (index < 0) return undefined
  const mine = issues(reference), theirs = issues(other), key = mine[index]!
  const once = (list: Issue[], test: (issue: Issue) => boolean) => { const hits = list.flatMap((issue, at) => test(issue) ? [at] : []); return hits.length === 1 ? hits[0] : undefined }
  const pair = (test: (issue: Issue) => boolean) => once(mine, test) === index ? once(theirs, test) : undefined
  const named = key.rest.length >= 2
  let hit: number | undefined
  if (key.date || named) hit = pair(issue => issue.date === key.date && issue.rest === key.rest)
  if (hit === undefined && key.date) {
    hit = pair(issue => issue.date === key.date)
    if (hit !== undefined && !(theirs[hit]!.rest.includes(key.rest) || key.rest.includes(theirs[hit]!.rest))) hit = undefined
  }
  if (hit === undefined && named) {
    hit = pair(issue => issue.rest === key.rest)
    if (hit !== undefined && theirs[hit]!.date && key.date) hit = undefined
  }
  return hit === undefined ? undefined : other.episodes[hit]
}

const qualityFor = (width: number, height: number): Quality | undefined => width >= 3800 || height >= 2100 ? '4K' : width >= 1900 || height >= 1000 ? '1080P' : width >= 1200 || height >= 700 ? '720P' : width >= 600 || height >= 400 ? '480P' : undefined
const qualityRank: Record<Quality, number> = { '4K': 4, '1080P': 3, '720P': 2, '480P': 1 }

export function manifestVariants(text: string, base: URL): Array<{ url: string; quality?: Quality; bandwidth: number; audioGroup?: string }> {
  const lines = text.split(/\r?\n/).map(l => l.trim())
  return lines.flatMap((line, index) => {
    if (!line.startsWith('#EXT-X-STREAM-INF:') || !lines[index + 1] || lines[index + 1]!.startsWith('#')) return []
    let url: URL
    try { url = new URL(lines[index + 1]!, base) } catch { return [] }
    if (!['http:', 'https:'].includes(url.protocol)) return []
    const size = /RESOLUTION=(\d+)x(\d+)/.exec(line)
    const audioGroup = hlsAttributes(line).get('AUDIO')
    return [{ url: url.href, quality: size ? qualityFor(Number(size[1]), Number(size[2])) : undefined,
      bandwidth: Number(/(?:^|[,:])BANDWIDTH=(\d+)/.exec(line)?.[1] ?? 0), audioGroup }]
  })
}

/**
 * The line every episode number refers to: the most complete one, best-ranked source first.
 * A list that is only an order (episodes with specials mixed in) counts its extras as episodes,
 * so it is the reference only when no line says which entry is which.
 */
export function referenceLine(lines: Line[]): Line | undefined {
  const reliable = lines.filter(line => numbering(line).numeric || numbering(line).titled)
  return (reliable.length ? reliable : lines).reduce<Line | undefined>((best, line) => !best || numbering(line).count > numbering(best).count ? line : best, undefined)
}

/** For the main-process log only: an error with the system error behind it. */
const reason = (error: unknown) => error instanceof Error ? [error.message, (error.cause as NodeJS.ErrnoException | undefined)?.code ?? (error.cause as Error | undefined)?.message].filter(Boolean).join(' / ') : String(error)

export class PlaybackService {
  private readonly cache = new Map<string, Cached<Catalogue>>()
  private readonly inflight = new Map<string, Promise<Catalogue>>()
  // A large imported pool must leave room for built-in requests when their manifest arrives.
  private readonly limiter = new WorkLimiter(CATALOGUE_CONCURRENCY)
  private readonly customLimiter = new WorkLimiter(CATALOGUE_CONCURRENCY)
  private readonly resolved = new Map<string, Cached<Promise<Playback>>>()
  /** Sources whose last request failed: how often in a row, since when, and until when they are left alone. */
  private readonly failures = new Map<string, { count: number; until: number; since: number }>()
  private readonly selected = new Map<string, string>()
  /** Work → the source its viewer asked for; the next episodes start there too. */
  private readonly preferred = new Map<string, string>()
  private readonly preferenceRevisions = new Map<string, number>()
  private readonly manualIntents = new Map<string, number>()
  private readonly selectionIntents = new Map<string, { intent: number; key: string }>()
  private readonly proposals = new Map<string, { id: number; accept: () => boolean }>()
  private revisionClock = 0
  /** Work → the last source that won; used only to break a tie in the next episode's race. */
  private readonly winners = new Map<string, string>()
  /** Work + source → until when it is asked after the others: it failed or was slow for this work. */
  private readonly behind = new Map<string, number>()
  private sourcePool?: RoutePool
  constructor(private readonly options: ServiceOptions) {}

  private async loadDefaultRules(): Promise<SourceRules> {
    return this.options.loadDefaultRules?.() ?? this.options.rules ?? EMPTY_SOURCE_RULES
  }

  refreshDefaultCatalogues() {
    this.cache.clear()
    this.inflight.clear()
    this.resolved.clear()
  }

  async builtInSources(): Promise<string[]> {
    return enabledSources((await this.loadDefaultRules()).sources).map(source => source.name)
  }

  private async updateSourcePool() {
    if (!this.options.routes) return undefined
    const pool = await this.options.routes.pool()
    checkRoutePool(pool)
    if (pool.signal === this.sourcePool?.signal) return this.sourcePool
    this.sourcePool = pool
    for (const cache of [this.cache, this.inflight, this.resolved, this.selected, this.winners, this.preferred, this.proposals,
      this.selectionIntents, this.preferenceRevisions, this.manualIntents, this.failures, this.behind]) cache.clear()
    return pool
  }

  private primary(candidates: Candidate[]): Line | undefined {
    const verified = candidates.filter(candidate => !candidate.weak)
    return referenceLine((verified.length ? verified : candidates).flatMap(candidate => candidate.lines))
  }

  private keyAt(candidates: Candidate[], episode: number, single: boolean): string | undefined {
    const line = !single && this.primary(candidates)
    return line && !numbering(line).numeric ? positionalKeys(line)[episode - 1] : undefined
  }

  private workKey(item: MediaItem, hints: WorkHints): string {
    return [item.id, item.title, item.year ?? '', item.type, item.region ?? '', hints.single ?? '', hints.totalEpisodes ?? '', ...(hints.aliases ?? [])].join('|')
  }

  private forgetPrepared(work: string) {
    for (const key of this.resolved.keys()) if (key.startsWith(work + '|')) this.resolved.delete(key)
  }

  private revision(work: string): number {
    const value = this.preferenceRevisions.get(work) ?? ++this.revisionClock
    this.preferenceRevisions.delete(work)
    this.preferenceRevisions.set(work, value)
    this.trimRevisions()
    return value
  }

  private trimRevisions() {
    while (this.preferenceRevisions.size > 512) {
      const old = this.preferenceRevisions.keys().next().value!
      this.preferenceRevisions.delete(old); this.manualIntents.delete(old); this.forgetPrepared(old)
    }
  }

  private prefer(work: string, source: string) {
    if (!this.preferred.has(work) && this.preferred.size >= 256) {
      const old = this.preferred.keys().next().value!
      this.preferred.delete(old); this.preferenceRevisions.set(old, ++this.revisionClock); this.forgetPrepared(old)
    }
    this.preferred.set(work, source)
    this.preferenceRevisions.set(work, ++this.revisionClock)
    this.trimRevisions()
    this.forgetPrepared(work)
    for (const key of this.selected.keys()) if (key.startsWith(work + ':')) this.selected.delete(key)
  }

  async availability(item: MediaItem, hints: WorkHints = {}, preferredEpisode?: number, episodeKey?: string): Promise<Availability> {
    const pool = await this.updateSourcePool()
    const single = hints.single ?? item.type === 'movie'
    const catalogue = await this.candidates(item, hints, pool)
    checkRoutePool(pool)
    let result: CatalogueResult = catalogue
    let available = this.catalogueAvailability(result.items, single)
    if (catalogue.complete && (episodeKey ? !available.episodeKeys?.includes(episodeKey)
      : preferredEpisode !== undefined && episodeToPlay(available, preferredEpisode) !== preferredEpisode)) {
      result = await catalogue.complete
      checkRoutePool(pool)
      available = this.catalogueAvailability(result.items, single)
    }
    if (result.defaultRulesError && (preferredEpisode !== undefined || episodeKey !== undefined) &&
      !this.episodeAttempts(result.items, preferredEpisode ?? 1, single, episodeKey).length) throw result.defaultRulesError
    return available
  }

  private catalogueAvailability(candidates: Candidate[], single: boolean): Availability {
    const line = this.primary(candidates)
    if (!line) throw new Error(extra.sourceUnavailable)
    const plan = numbering(line)
    if (single) return {}
    if (!plan.numeric) return { episodeKeys: positionalKeys(line), ...(plan.count > 1 ? { episodes: plan.count } : {}), ...(plan.titled ? { episodeTitles: line.episodes.map(e => e.title) } : {}) }
    if (plan.count <= 1) return {}
    const numbers = new Set<number>()
    for (const candidate of candidates) for (const line of candidate.lines) {
      const other = numbering(line)
      if (other.numeric) for (const number of other.byNumber.keys()) numbers.add(number)
    }
    return { episodes: plan.count, ...(numbers.size < plan.count ? { episodeNumbers: [...numbers].sort((a, b) => a - b) } : {}) }
  }

  /**
   * A playable address for an episode. The choice is reused for a few minutes, so asking ahead
   * (the detail page, the episode before) makes pressing play immediate; `retry` always chooses
   * anew, and so does `from`, which names the one source the viewer asked for.
   */
  async resolve(item: MediaItem, episode: number, quality?: Quality, retry = false, hints: WorkHints = {}, from?: string, retryFailure?: 'probe' | 'stall', propose = false, options: ResolveOptions = {}): Promise<Playback> {
    const pool = await this.updateSourcePool()
    checkRoutePool(pool)
    if (!Number.isInteger(episode) || episode < 1 || episode > 10000) throw new Error('集数无效')
    const revision = this.revision(item.id)
    const intent = from ? ++this.revisionClock : undefined
    if (intent !== undefined) this.manualIntents.set(item.id, intent)
    const work = this.workKey(item, hints)
    const single = hints.single ?? item.type === 'movie'
    const catalogue = this.cache.get(work)
    const fresh = catalogue && catalogue.expires > Date.now()
    const identity = options.episodeKey ?? episode
    const cacheIdentity = options.episodeKey ?? (fresh ? this.keyAt(catalogue.value.items, episode, single) : undefined) ?? episode
    const key = [work, cacheIdentity, quality ?? '', revision].join('|')
    const selectionKey = item.id + ':' + identity
    const known = this.resolved.get(key)
    if ((single || options.episodeKey || fresh) && !propose && !retry && !from && known && known.expires > Date.now() && this.selectionIntents.get(selectionKey)?.key === key) {
      const selected = this.selected.get(selectionKey)
      if (!selected || !this.options.health?.rankFor(selected, item.id).cooled) {
        const result = await known.value
        checkRoutePool(pool)
        return result
      }
    }
    const selectionIntent = ++this.revisionClock
    this.proposals.delete(selectionKey)
    this.selectionIntents.delete(selectionKey)
    this.selectionIntents.set(selectionKey, { intent: selectionIntent, key })
    while (this.selectionIntents.size > 512) this.selectionIntents.delete(this.selectionIntents.keys().next().value!)
    const isCurrent = () => !pool?.signal.aborted && this.selectionIntents.get(selectionKey)?.intent === selectionIntent &&
      (from ? this.manualIntents.get(item.id) === intent : this.preferenceRevisions.get(item.id) === revision)
    const task = this.choose(item, episode, quality, retry, hints, from, retryFailure, isCurrent, options, pool)
      .then(result => { checkRoutePool(pool); return result }, error => { checkRoutePool(pool); throw error })
    if (propose) {
      const candidate = await task
      if (isCurrent()) {
        if (this.proposals.size >= 512) this.proposals.delete(this.proposals.keys().next().value!)
        this.proposals.set(selectionKey, { id: selectionIntent, accept: () => {
          if (!isCurrent()) return false
          this.select(item.id, identity, candidate.sourceKey!, from)
          const current = [work, cacheIdentity, quality ?? '', this.revision(item.id)].join('|')
          this.cachePlayback(current, task)
          this.selectionIntents.set(selectionKey, { intent: selectionIntent, key: current })
          return true
        } })
      }
      return { ...candidate, selectionId: selectionIntent }
    }
    const chosen = task.then(candidate => {
      if (isCurrent()) this.select(item.id, identity, candidate.sourceKey!, from)
      return candidate
    })
    this.cachePlayback(key, chosen)
    if (from) void chosen.then(() => {
      if (!isCurrent() || this.preferred.get(item.id) !== from) return
      const current = [work, cacheIdentity, quality ?? '', this.revision(item.id)].join('|')
      this.cachePlayback(current, chosen)
      this.selectionIntents.set(selectionKey, { intent: selectionIntent, key: current })
    }, () => {})
    chosen.catch(() => { if (this.resolved.get(key)?.value === chosen) this.resolved.delete(key) })
    return chosen
  }

  acceptSwitch(work: string, episode: number, id: number, episodeKey?: string): boolean {
    const key = work + ':' + (episodeKey ?? episode)
    const proposal = this.proposals.get(key)
    if (proposal?.id !== id) return false
    this.proposals.delete(key)
    return proposal.accept()
  }

  private select(work: string, episode: number | string, source: string, from?: string) {
    if (from) this.prefer(work, from)
    if (this.selected.size > 512) this.selected.delete(this.selected.keys().next().value!)
    this.selected.set(work + ':' + episode, source)
    if (this.winners.size > 256) this.winners.delete(this.winners.keys().next().value!)
    this.winners.set(work, source)
  }

  private cachePlayback(key: string, task: Promise<Playback>) {
    this.resolved.delete(key)
    if (this.resolved.size >= 64) this.resolved.delete(this.resolved.keys().next().value!)
    this.resolved.set(key, { value: task, expires: Date.now() + RESOLVED_MS })
  }

  /** The sources that carry an episode, best first, and the one it is playing from. */
  async sources(item: MediaItem, episode: number, hints: WorkHints = {}, episodeKey?: string): Promise<PlaySources> {
    const pool = await this.updateSourcePool()
    const single = hints.single ?? item.type === 'movie'
    const catalogue = await this.candidates(item, hints, pool)
    let result: CatalogueResult = catalogue
    let attempts = this.episodeAttempts(result.items, episode, single, episodeKey)
    if (!attempts.length && catalogue.complete) {
      result = await catalogue.complete
      attempts = this.episodeAttempts(result.items, episode, single, episodeKey)
    }
    checkRoutePool(pool)
    if (!attempts.length) throw result.defaultRulesError ?? new Error(extra.noEpisode)
    // 每条线路顺带记下它这次答了多久：观众靠这个数字判断这条线路是不是活的、有没有这部片。
    const measured = new Map<string, number>()
    for (const candidate of result.items) {
      const ms = candidate.ms
      if (ms === undefined) continue
      const before = measured.get(candidate.source.key)
      if (before === undefined || ms < before) measured.set(candidate.source.key, ms)
    }
    const line = (key: string, name: string) => {
      const ms = measured.get(key)
      return { key, name, ...(ms === undefined ? {} : { ms }) }
    }
    const list = [...new Map(attempts.map(attempt => [attempt.source.key, line(attempt.source.key, attempt.source.name)])).values()]
    const key = episodeKey ?? this.keyAt(result.items, episode, single)
    const current = (key ? this.selected.get(item.id + ':' + key) : undefined) ?? this.selected.get(item.id + ':' + episode)
    // Every enabled route, whether or not it carries this episode: the picker must stay reachable
    // even when only one route can play the episode, or switching away strands the viewer.
    const carrying = new Set(list.map(entry => entry.key))
    const all = enabledSources((await this.loadDefaultRules()).sources, pool)
      .map(source => ({ ...line(source.key, source.name), carries: carrying.has(source.key) }))
    return { list, all, ...(current && (list.some(entry => entry.key === current) || all.some(entry => entry.key === current)) ? { current } : {}) }
  }

  private episodeAttempts(candidates: Candidate[], episode: number, single: boolean, episodeKey?: string) {
    let primary = this.primary(candidates)
    if (episodeKey) {
      const carries = (line: Line) => !numbering(line).numeric && positionalKeys(line).includes(episodeKey)
      if (!primary || !carries(primary)) primary = candidates.flatMap(c => c.lines).find(carries)
      if (!primary) return []
      episode = positionalKeys(primary).indexOf(episodeKey) + 1
    }
    const plan = primary && numbering(primary)
    const wanted = plan?.byNumber.get(episode)
    return candidates.flatMap(c => c.lines.flatMap(line => {
      const other = numbering(line)
      // A film is its first entry on any line. Otherwise numbered lines agree by number, and a
      // positional line is only interchangeable where it lists the same issue (see sameIssue).
      let target: Episode | undefined
      if (single) target = episode === 1 ? line.episodes[0] : undefined
      else if (plan?.numeric) target = other.numeric ? other.byNumber.get(episode) : undefined
      else if (line === primary) target = wanted
      else if (primary && wanted && !other.numeric) {
        const key = episodeKey ?? positionalKeys(primary)[episode - 1]!
        const index = positionalKeys(line).indexOf(key)
        target = index >= 0 ? line.episodes[index] : sameIssue(wanted, primary, line)
      }
      if (!target) return []
      // A stable identity for one line address: mirrors of the same source list the same
      // episode under different addresses, and each has to be tried on its own.
      const candidateId = createHash('sha256').update(c.source.key + '\n' + target.url +
        (target.routePlay ? '\n' + target.routePlay.flag : '')).digest('hex')
      return [{ ...c, line, target, candidateId }]
    }))
  }

  private async choose(item: MediaItem, episode: number, quality: Quality | undefined, retry: boolean, hints: WorkHints, from: string | undefined, retryFailure: 'probe' | 'stall' | undefined, isCurrent: () => boolean, options: ResolveOptions, pool?: RoutePool): Promise<Playback> {
    const selectionKey = item.id + ':' + (options.episodeKey ?? episode)
    const previous = this.selected.get(selectionKey)
    // The player asks again when what it was given did not play.
    if (retry && previous) {
      this.setBack(item.id, previous)
      if (retryFailure) this.options.health?.recordFailure(previous, retryFailure, item.id, episode)
    }
    const back = (key: string) => Number((this.behind.get(this.behindKey(item.id, key)) ?? 0) > Date.now())
    const winner = this.winners.get(item.id)
    const single = hints.single ?? item.type === 'movie'
    const catalogue = await this.candidates(item, hints, pool)
    let complete = catalogue.complete
    let result: CatalogueResult = catalogue
    const episodeKey = options.episodeKey ?? this.keyAt(catalogue.items, episode, single)
    let candidates = this.episodeAttempts(catalogue.items, episode, single, episodeKey)
    if (!candidates.length && complete) {
      result = await complete
      complete = undefined
      candidates = this.episodeAttempts(result.items, episode, single, episodeKey)
    }
    checkRoutePool(pool)
    if (!candidates.length) throw result.defaultRulesError ?? new Error(extra.noEpisode)
    const healthRanks = new Map(candidates.map(attempt => [
      attempt,
      this.options.health?.rankFor(attempt.source.key, item.id) ?? { cooled: false, rank: 0.5 },
    ]))
    // A line address the player saw fail is not offered again; the rest of the same source's
    // addresses stay eligible.
    const excluded = new Set(retry && !from && !options.userRetry ? options.failedCandidates : undefined)
    const recovering = excluded.size > 0
    const attempts = candidates.filter(attempt => !excluded.has(attempt.candidateId) && (attempt.source.key === from || !healthRanks.get(attempt)!.cooled))
    attempts.sort((a, b) => {
      const score = (attempt: typeof a): SourceOrderScore => ({
        behind: Boolean(back(attempt.source.key)) || (healthRanks.get(attempt)?.cooled ?? false),
        previous: attempt.source.key === previous,
        winner: attempt.source.key === winner,
      })
      const order = compareSourceOrder(score(a), score(b), retry)
      if (order) return order
      return compareHealthRank(healthRanks.get(a)!, healthRanks.get(b)!)
    })
    // Give other providers the first chance. The old provider may have recovered in the meantime.
    const alternatives = retry && previous ? attempts.filter(attempt => attempt.source.key !== previous) : attempts
    const ordered = alternatives.length ? alternatives : attempts
    const lastChance = !from && ordered !== attempts ? attempts.filter(attempt => attempt.source.key === previous) : []
    // The source the viewer asked for is not raced against the others: it plays if it can.
    const asked = from ?? (retry ? undefined : this.preferred.get(item.id))
    const own = asked ? attempts.filter(attempt => attempt.source.key === asked) : []
    // 观众点名的那条线路先试，试不通再试别的：换线路是补救，不是背叛。
    // 之前这里把其余线路整个排除掉，一条线路不可用就直接报「未找到可用片源」。
    const rest = ordered.filter(attempt => !own.includes(attempt))
    const failed = new Map<typeof attempts[number], unknown>()
    // The picture that is enough: the one asked for, and nothing waits for more than 1080P.
    const enough = Math.min(qualityRank[quality ?? '1080P'], qualityRank['1080P'])
    // A picture that could not be read ranks between 480P and 720P: it does not win outright,
    // and it does not lose to one known to be small.
    const worth = (shown: Quality | undefined) => shown ? Math.min(qualityRank[shown], enough) : 1.5
    // Three sources are asked at a time. The next one starts the moment one drops out, or has
    // had its turn without delivering: one slow or dead provider cannot hold up another
    // provider's first picture, and which providers are slow depends on where the viewer is.
    const contest = (list: typeof attempts) => new Promise<Playback>((resolve, reject) => {
      const grace = this.options.firstSegmentGraceMs ?? FIRST_SEGMENT_GRACE_MS
      const turn = this.options.turnMs ?? TURN_MS
      const live = new Map<typeof list[number], { controller: AbortController; started: number; reached?: Reached }>()
      const startedAt = new Map<typeof list[number], number>()
      /** Sources whose first segment is in but whose picture is smaller than asked for, in the order they came in. */
      const held: Array<{ attempt: typeof list[number]; playback: Playback; score: DeliveryScore }> = []
      const timers = new Set<ReturnType<typeof setTimeout>>()
      let next = 0, over = false, settling = false, waiting = false
      const later = (work: () => void, ms: number) => {
        const timer = setTimeout(() => { timers.delete(timer); if (!over) work() }, ms)
        timers.add(timer)
      }
      const stop = (keep?: typeof list[number]) => {
        over = true
        pool?.signal.removeEventListener('abort', cancel)
        for (const timer of timers) clearTimeout(timer)
        for (const [attempt, entry] of live) {
          if (attempt === keep) continue
          // A full turn without a whole segment: slow from here, whatever it is elsewhere.
          if (!pool?.signal.aborted && Date.now() - entry.started >= turn) {
            this.setBack(item.id, attempt.source.key)
            this.options.health?.recordFailure(
              attempt.source.key,
              entry.reached ? 'first-segment' : 'probe',
              item.id,
              episode,
              Date.now(),
            )
          }
          if (attempt !== keep) entry.controller.abort()
        }
      }
      const cancel = () => { stop(); reject(new Error(extra.customRouteChanged)) }
      if (pool?.signal.aborted) return cancel()
      pool?.signal.addEventListener('abort', cancel, { once: true })
      // A source wins by delivering its whole first segment with the picture asked for. One
      // with a smaller picture gives up its place to the next source and wins when nothing
      // better has come in a moment later.
      const win = (attempt: typeof list[number], playback: Playback) => {
        if (over) return
        stop(attempt)
        const finished = Date.now()
        const started = startedAt.get(attempt) ?? finished
        if (isCurrent()) this.options.health?.recordSuccess(attempt.source.key, item.id, episode, finished, Math.max(0, finished - started) / 1000, playback.quality)
        resolve({ ...playback, candidateId: attempt.candidateId, builtIn: !isCustomSource(attempt.source) })
      }
      /** The best picture among those held; the earliest of equals. */
      const settleNow = () => { const best = held.reduce((a, b) => compareDelivery(b.score, a.score) > 0 ? b : a); win(best.attempt, best.playback) }
      // A picture below 720P is visibly poor: while another source's segment is on its way in,
      // it is given the same moment once more.
      let extended = false
      const settle = () => {
        const poor = held.every(entry => entry.score.picture < qualityRank['720P'])
        if (poor && !extended && [...live.values()].some(entry => entry.reached)) { extended = true; later(settleNow, this.options.betterPictureMs ?? BETTER_PICTURE_MS); return }
        settleNow()
      }
      const delivered = (attempt: typeof list[number], reached: Reached) => {
        if (over) return
        const margin = reached.margin()
        if (margin !== undefined && margin < PLAYBACK_HEADROOM) this.setBack(item.id, attempt.source.key)
        else this.behind.delete(this.behindKey(item.id, attempt.source.key))
        const value = worth(reached.shown)
        if (value >= enough && margin !== undefined && margin >= PLAYBACK_HEADROOM) return win(attempt, reached.playback)
        live.delete(attempt)
        held.push({ attempt, playback: reached.playback, score: { picture: value, margin } })
        if (!settling) { settling = true; later(settle, this.options.betterPictureMs ?? BETTER_PICTURE_MS) }
        start()
        if (!live.size) settleNow()
      }
      const lose = (attempt: typeof list[number], error: unknown) => {
        const entry = live.get(attempt)
        live.delete(attempt)
        if (over) return
        this.setBack(item.id, attempt.source.key)
        this.options.health?.recordFailure(
          attempt.source.key,
          entry?.reached ? 'first-segment' : 'probe',
          item.id,
          episode,
          Date.now(),
        )
        failed.set(attempt, error)
        start()
        if (live.size) return
        if (held.length) settleNow(); else { stop(); reject(new Error('片源暂时无法连接，请重试')) }
      }
      // When none has delivered a segment by the time the last one to start has had as long as
      // the first, the one whose download is coming in fastest plays.
      const patient = () => {
        waiting = false
        if (!live.size) return
        const wait = Math.max(...[...live.values()].map(entry => entry.started)) + grace - Date.now()
        if (wait > 0) { waiting = true; later(patient, wait); return }
        // One that delivered is waiting for a better picture; that wait ends by itself.
        if (held.length) return
        const answered = [...live].filter(([, entry]) => entry.reached)
        // Nobody has answered yet; each gives up on its own (REACH_MS).
        if (!answered.length) { waiting = true; later(patient, 100); return }
        const score = (entry: { reached?: Reached }): DeliveryScore => ({ picture: worth(entry.reached!.shown), margin: entry.reached!.margin() })
        const rate = (entry: { started: number; reached?: Reached }) => entry.reached!.received() / Math.max(1, Date.now() - entry.started)
        const [attempt, entry] = answered.reduce((a, b) => { const compared = compareDelivery(score(b[1]), score(a[1])); return (compared > 0 || (compared === 0 && rate(b[1]) > rate(a[1]))) ? b : a })
        const margin = entry.reached!.margin()
        if (margin !== undefined && margin < PLAYBACK_HEADROOM) this.setBack(item.id, attempt.source.key)
        win(attempt, entry.reached!.playback)
      }
      const start = () => {
        if (over) return
        const fresh = () => [...live.values()].filter(entry => Date.now() - entry.started < turn).length
        while (next < list.length && fresh() < 3 && live.size < LIVE_MAX) {
          const attempt = list[next++]!, asked = Date.now()
          const entry: { controller: AbortController; started: number; reached?: Reached } = { controller: new AbortController(), started: asked }
          live.set(attempt, entry)
          startedAt.set(attempt, asked)
          // After its turn it keeps downloading, and no longer holds back the next source.
          later(start, turn + 5)
          this.probe(attempt.target, attempt.source, quality, entry.controller.signal, attempt.rules).then(reached => {
            if (over) return
            entry.reached = reached
            if (reached.playback.duration !== undefined) this.options.health?.observeDuration(item.id, episode, attempt.source.key, reached.playback.duration)
            reached.whole.then(() => delivered(attempt, reached), error => lose(attempt, error))
          }, error => {
            if (!over) this.options.onSourceFailure?.(attempt.source.key, 'probe: ' + reason(error), Date.now() - asked)
            lose(attempt, error)
          })
        }
        if (!waiting && live.size) { waiting = true; later(patient, grace) }
      }
      start()
      if (!live.size) reject(new Error('片源暂时无法连接，请重试'))
    })
    const eligible = (attempt: typeof attempts[number]) => attempt.source.key === from || !this.options.health?.rankFor(attempt.source.key, item.id).cooled
    for (const group of [own, rest, lastChance]) {
      const list = group.filter(eligible)
      if (list.length) { try { return await contest(list) } catch { /* Continue with the remaining candidates. */ } }
    }
    // An early catalogue can list a broken address while a usable one is still answering.
    const tried = new Set([...failed.keys()].map(attempt => attempt.candidateId))
    if (complete) result = await complete
    const all = complete ? this.episodeAttempts(result.items, episode, single, episodeKey) : candidates
    checkRoutePool(pool)
    // 迟到的片源记录也一并纳入：点名的线路已经试过了，这里该轮到最后才到的那些。
    const remaining = all.filter(attempt => !excluded.has(attempt.candidateId) && !tried.has(attempt.candidateId))
    const late = remaining.filter(eligible)
    if (late.length) { try { return await contest(late) } catch { /* Try explicitly requested recovery below. */ } }
    // Automatic recovery reaches the addresses that health ranking has set back, too: a line
    // that actually failed in the player has to be used up before the player is told so.
    if (options.userRetry || recovering) {
      const cooled = remaining.filter(attempt => !late.includes(attempt))
      if (cooled.length) { try { return await contest(cooled) } catch { /* Report the media failure. */ } }
    }
    if (from && !own.length && !all.some(attempt => attempt.source.key === from)) {
      if (result.defaultRulesError && !pool?.sources.some(source => source.key === from)) throw result.defaultRulesError
      throw new Error(extra.noEpisode)
    }
    // A reset connection or a deadline says nothing about the episode. Before telling the viewer
    // that it cannot be played, ask once more those that failed that way.
    const again = [...own, ...rest].filter(attempt => eligible(attempt) && TRANSIENT.test(reason(failed.get(attempt)))).slice(0, 3)
    if (again.length) { try { return await contest(again) } catch { /* reported below */ } }
    if (recovering) throw new Error(extra.linesExhausted)
    throw new Error('片源暂时无法连接，请重试')
  }

  /** A source that failed or was slow just now is asked after the others for this work. */
  private setBack(itemId: string, source: string) {
    const now = Date.now()
    if (this.behind.size >= 1024) {
      for (const [key, until] of this.behind) if (until <= now) this.behind.delete(key)
      if (this.behind.size >= 1024) this.behind.delete(this.behind.keys().next().value!)
    }
    this.behind.set(this.behindKey(itemId, source), now + SET_BACK_MS)
  }
  private behindKey(itemId: string, source: string) { return `${itemId}:${source}` }

  /**
   * Reaches an episode on one source. Resolves when the start of its first segment has arrived
   * and the size of its picture has been read from it (`shown`; undefined when it cannot be
   * read); `whole` settles when that segment has been read to the end. What was read — the
   * playlists, the key and that segment — is handed to the proxy, so the player's first
   * requests are answered from memory instead of being sent to the source a second time.
   */
  private async probe(episode: Episode, configuredSource: PlaySource, quality: Quality | undefined, cancel: AbortSignal, rules: SourceRules): Promise<Reached> {
    const own = new AbortController()
    const reach = AbortSignal.any([cancel, own.signal, AbortSignal.timeout(REACH_MS)])
    const body = AbortSignal.any([cancel, own.signal, AbortSignal.timeout(FIRST_SEGMENT_MS)])
    const within = <T>(work: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
      const late = () => reject(new Error('片源响应超时'))
      if (reach.aborted) return late()
      reach.addEventListener('abort', late, { once: true })
      work.then(resolve, reject).finally(() => reach.removeEventListener('abort', late))
    })
    try {
      const custom = isCustomSource(configuredSource) ? configuredSource : undefined
      const resolved = custom ? await resolveCustomEpisode(custom, episode, readRoute, reach, this.options.spiders ?? this.options.routes?.spiders) : undefined
      if (resolved) episode = resolved
      const headers = resolved?.headers
      const source = custom && headers ? { ...custom, custom: { ...custom.custom, headers } } : configuredSource
      const scope = customMediaScope(source)
      if (episode.format === 'mp4') {
        const { response } = await openPublic(episode.url, { headers: { ...headers, Range: 'bytes=0-16383' }, signal: reach })
        let head = Buffer.alloc(0)
        try {
          if (![200, 206].includes(response.statusCode ?? 0) || /text\/html|application\/(?:json|xml)|\+(?:json|xml)(?:[;\s]|$)/i.test(String(response.headers['content-type']))) throw new Error('媒体不可用')
          head = await within((async () => {
            const parts: Buffer[] = []
            let size = 0
            for await (const chunk of response) {
              const part = Buffer.from(chunk).subarray(0, 16384 - size)
              parts.push(part); size += part.length
              const prefix = Buffer.concat(parts)
              if (isMp4Head(prefix) || size >= 16384) return prefix
            }
            return Buffer.concat(parts)
          })())
          if (!isMp4Head(head)) throw new Error('媒体不可用')
        } finally { response.destroy() }
        const reading = mp4Duration(head)
        // A fresh address each time: Chromium can retain a native media read that failed even
        // for a no-store response, so reusing the same proxy URL would replay that failure.
        const url = this.options.proxy.registerMedia(episode.url, source, { fresh: true, rules })
        return { playback: { url, format: 'mp4', sourceKey: source.key, duration: reading.seconds ?? undefined, durationSource: reading.source, ...mp4Chapters(head, reading.seconds) }, whole: Promise.resolve(), margin: () => undefined, received: () => head.length }
      }
      let current = episode.url; let selected: Quality | undefined; let qualities: Quality[] | undefined; let preserveTimeline = false
      for (let depth = 0; depth < 4; depth++) {
        const { text, url } = await getText(current, { signal: reach, headers }, 4 * 1024 * 1024)
        if (!text.trimStart().startsWith('#EXTM3U')) throw new Error('播放清单无效')
        if (/#EXT-X-MEDIA:.*TYPE=(?:AUDIO|SUBTITLES)/.test(text)) preserveTimeline = true
        const variants = manifestVariants(text, url)
        // A playlist that is complete will read the same when the player asks for it; a live one will not.
        if (variants.length || /#EXT-X-ENDLIST/.test(text)) this.options.proxy.warm(current, url, Buffer.from(text), 'application/vnd.apple.mpegurl', scope)
        if (variants.length) {
          qualities = [...new Set(variants.flatMap(v => v.quality ? [v.quality] : []))].sort((a, b) => qualityRank[b] - qualityRank[a])
          const desired = qualityRank[quality ?? '1080P']
          const variant = variants.sort((a, b) => Math.abs((a.quality ? qualityRank[a.quality] : desired) - desired) - Math.abs((b.quality ? qualityRank[b.quality] : desired) - desired) || b.bandwidth - a.bandwidth)[0]!
          const audio = variant.audioGroup && requiredAudioPlaylist(text, variant.audioGroup, url)
          if (audio) {
            preserveTimeline = true
            const track = await getText(audio, { signal: reach, headers })
            if (!track.text.trimStart().startsWith('#EXTM3U') || !/^\s*#EXTINF:/m.test(track.text)) throw new Error('音轨清单无效')
            if (track.text.includes('#EXT-X-ENDLIST')) {
              this.options.proxy.warm(audio.href, track.url, Buffer.from(track.text), 'application/vnd.apple.mpegurl', scope)
            }
          }
          selected = variant.quality; current = variant.url; continue
        }
        // The segment the player will ask for first: the first one left after ad removal.
        const filtered = preserveTimeline ? text : filterPlaylist(text, url, source, rules).text
        const reading = hlsDuration(filtered)
        const first = /#EXTINF:/.test(text) ? this.options.proxy.firstSegment(text, url, source, preserveTimeline, rules) : undefined
        if (!first) throw new Error('播放清单没有媒体分片')
        const segment = first.url
        // Nothing plays without the key, so a source that cannot hand it over has not been reached.
        const secret = first.cipher ? within(this.key(first.cipher.key, reach, headers, scope)) : undefined
        secret?.catch(() => {})
        const segmentStarted = Date.now()
        const range = first.range
        const requestHeaders = range ? { ...headers, Range: range.header } : headers
        const { response } = await within(openPublic(segment, { signal: body, headers: requestHeaders }))
        const length = response.headers['content-encoding'] ? NaN : Number(response.headers['content-length'])
        let stream: AsyncIterable<Buffer> = response
        try {
          if (/text\/html/i.test(String(response.headers['content-type']))) throw new Error('媒体分片不可用')
          if (range) {
            const skip = hlsRangeOffset(range, response.statusCode ?? 0, response.headers['content-range'], length)
            if (response.statusCode === 200) stream = byteRangeChunks(response, skip, range.length)
          } else if (response.statusCode !== 200 && response.statusCode !== 206) throw new Error('媒体分片不可用')
          // 有些片源对不带 Range 的请求也回 206，内容仍是从头开始的那一段，照常可用

        } catch (cause) {
          response.destroy()
          throw new Error(`媒体分片不可用（${response.statusCode}）`, { cause })
        }
        // Need at least actual bytes, not merely a successful HTTP response.
        const chunks = stream[Symbol.asyncIterator]()
        const opening = await within(chunks.next()).catch(error => { response.destroy(); throw error })
        if (opening.done || !opening.value.length) { response.destroy(); throw new Error('媒体分片为空') }
        const declared = range?.length ?? length
        // A partial resource must never occupy the whole-resource cache key.
        const shared = range ? undefined : this.options.proxy.share(segment, String(response.headers['content-type'] ?? ''), declared > 0 ? declared : undefined, scope)
        shared?.write(opening.value)
        let size = opening.value.length, ended = false, complete = false, measuredUntil: number | undefined
        let shown: Quality | undefined
        try {
          // What the segment holds, rather than what its playlist says about it.
          const key = await secret
          const head = [opening.value]
          const clear = () => { const bytes = Buffer.concat(head); return first.cipher ? clearHead(bytes, key!, first.cipher.iv) : bytes }
          let start = first.sealed ? undefined : clear()
          let picture = start && pictureOf(start)
          // Only a transport stream is read further, and not far: a slow source is not kept
          // waiting for something its segment may not hold.
          while (!picture && start && (start.length < 188 || start[0] === 0x47) && size < PICTURE_BYTES) {
            const next = await within(chunks.next())
            if (next.done) { ended = true; break }
            size += next.value.length; head.push(next.value); shared?.write(next.value)
            start = clear(); picture = pictureOf(start)
          }
          shown = picture && qualityFor(picture.width, picture.height)
        } catch (error) { response.destroy(); shared?.fail(); throw error }
        const whole = (async () => {
          try {
            for (let next = ended ? { done: true as const, value: undefined } : await chunks.next(); !next.done; next = await chunks.next()) {
              size += next.value.length
              // Too large to keep and nobody reading along: it has shown its speed.
              if (shared?.write(next.value) === false) { measuredUntil = Date.now(); response.destroy(); return }
            }
            if (declared > 0 && declared !== size) throw new Error('媒体分片不完整')
            complete = true; measuredUntil = Date.now()
            shared?.end()
          } catch (error) { shared?.fail(); throw error }
        })()
        whole.catch(() => {})
        // Multi-track manifests retain their master so HLS.js sees synchronized audio/subtitles.
        const target = preserveTimeline ? episode.url : current
        // Where the source offers several pictures the viewer chooses among them by their names;
        // where it offers one, its name is the picture that was read.
        const several = Boolean(qualities && qualities.length > 1)
        const label = several ? selected : shown ?? selected
        const durationFields = reading.seconds !== null
          ? { duration: reading.seconds, durationSource: reading.source, ...(reading.fingerprint ? { manifestFingerprint: reading.fingerprint } : {}) }
          : { durationSource: 'missing' as const }
        return { playback: { url: this.options.proxy.registerMedia(target, source, { preserveTimeline, rules }), format: 'hls', sourceKey: source.key, ...durationFields, ...hlsChapters(filtered), ...(!preserveTimeline && label ? { quality: label } : {}), ...(!preserveTimeline && several ? { qualities } : {}) }, whole, shown: shown ?? selected, margin: () => playbackMargin(first.seconds, declared > 0 ? declared : undefined, size, (measuredUntil ?? Date.now()) - segmentStarted, complete), received: () => size }
      }
      throw new Error('播放清单嵌套过深')
    } catch (error) { own.abort(); throw error }
  }

  /** The key of an AES-128 playlist, kept for the player's own request for it. */
  private async key(address: URL, signal: AbortSignal, headers?: Record<string, string>, scope?: string): Promise<Buffer> {
    const { response, url } = await openPublic(address, { signal, headers })
    if (response.statusCode !== 200) { response.destroy(); throw new Error(`播放密钥不可用（${response.statusCode}）`) }
    const key = await readLimited(response, 4096)
    if (key.length !== 16) throw new Error('播放密钥无效')
    this.options.proxy.warm(address.href, url, key, String(response.headers['content-type'] ?? 'application/octet-stream'), scope)
    return key
  }

  private async candidates(item: MediaItem, hints: WorkHints, pool?: RoutePool): Promise<Catalogue> {
    checkRoutePool(pool)
    const key = this.workKey(item, hints)
    const cached = this.cache.get(key)
    if (cached && cached.expires > Date.now()) return cached.value
    const active = this.inflight.get(key); if (active) return active
    const task = this.searchCandidates(item, hints, pool).then(catalogue => {
      checkRoutePool(pool)
      if (this.inflight.get(key) !== task) return catalogue
      if (this.cache.size >= 128 && !this.cache.has(key)) this.cache.delete(this.cache.keys().next().value!)
      const entry = { value: catalogue, expires: Date.now() + catalogueLifetime(catalogue) }
      this.cache.set(key, entry)
      void catalogue.complete?.then(result => {
        if (pool?.signal.aborted || this.cache.get(key) !== entry) return
        const changed = catalogue.items !== result.items
        catalogue.complete = undefined
        catalogue.items = result.items
        catalogue.defaultRulesError = result.defaultRulesError
        entry.expires = Date.now() + catalogueLifetime(result)
        if (changed) this.options.onCatalogueUpdate?.(item.id)
      }, () => { if (this.cache.get(key) === entry) this.cache.delete(key) })
      return catalogue
    }).finally(() => { if (this.inflight.get(key) === task) this.inflight.delete(key) })
    this.inflight.set(key, task); return task
  }

  /**
   * 条目自带「从哪个片源的哪条记录来」这个身份时，直接按记录号问那条线路，不用再按片名搜。
   *
   * 短剧是 sd-<片源>-<记录号>，直接搜片源得到的条目是 sf-<片源>_<记录号>。采集站的搜索常漏掉
   * 自家有的片子，按标题搜就白搜了；就算搜到，也可能命中同名的另一部。
   */
  private async ownedCandidate(item: MediaItem): Promise<Candidate | undefined> {
    const parsed = /^sd-([a-z0-9]+)-(.+)$/i.exec(item.id) ?? parseSourceItemId(item.id)
    if (!parsed) return undefined
    const key = 'sourceKey' in parsed ? parsed.sourceKey : parsed[1]!
    const vodId = 'vodId' in parsed ? parsed.vodId : parsed[2]!
    const rules = await this.loadDefaultRules().catch(() => undefined)
    const source = rules && enabledSources(rules.sources).find(entry => entry.key === key)
    if (!rules || !source) return undefined
    try {
      const url = new URL(source.api)
      url.searchParams.set('ac', 'detail')
      url.searchParams.set('ids', vodId)
      const asked = Date.now()
      const payload = JSON.parse((await getText(url, { signal: AbortSignal.timeout(this.options.searchTimeoutMs ?? 9000) })).text) as { list?: RawVod[] }
      const raw = payload.list?.find(row => String(row.vod_id) === vodId)
      if (!raw) return undefined
      const lines = parseLines(String(raw.vod_play_from ?? ''), String(raw.vod_play_url ?? ''))
      if (!lines.length) return undefined
      return { source, rules, vodId, lines, ms: Date.now() - asked, dubbed: titleKey(String(raw.vod_name)).dubbed, weak: false }
    } catch {
      return undefined
    }
  }

  /**
   * 关键词直接问每条线路，不经过豆瓣条目。
   *
   * 返回的是"线路 + 这条线路上有哪些片子"：每条线路报自己的耗时，界面据此显示延迟，
   * 观众也就知道哪条线路真的收录了这部片。命中项的 id 带着线路和记录号，能直接打开和播放。
   */
  async searchByKeyword(query: string): Promise<SourceSearchResult> {
    const keyword = query.trim()
    const started = Date.now()
    if (!keyword) return { query: keyword, groups: [], errors: [], took: 0 }
    const pool = await this.updateSourcePool()
    checkRoutePool(pool)
    const rules = await this.loadDefaultRules()
    const sources = enabledSources(rules.sources, pool)
    const errors: { source: string; message: string }[] = []
    const runs = sources.map(source => (isCustomSource(source) ? this.customLimiter : this.limiter).run(async () => {
      checkRoutePool(pool)
      const signal = pool ? AbortSignal.any([AbortSignal.timeout(this.options.searchTimeoutMs ?? 9000), pool.signal]) : AbortSignal.timeout(this.options.searchTimeoutMs ?? 9000)
      const asked = Date.now()
      try {
        const payload = isCustomSource(source)
          ? await readCustomCatalogue(source, readRoute, { wd: keyword, pg: '1' }, signal, this.options.spiders ?? this.options.routes?.spiders)
          : await (async () => {
            const url = new URL(source.api)
            url.searchParams.set('ac', 'videolist')
            url.searchParams.set('wd', keyword)
            url.searchParams.set('pg', '1')
            return JSON.parse((await getText(url, { signal })).text) as { list?: RawVod[] }
          })()
        const rows = (Array.isArray(payload.list) ? payload.list : []).slice(0, 40)
        const excluded = new Set(source.excludedRecordIds ?? [])
        const items: MediaItem[] = []
        const seen = new Set<string>()
        for (const raw of rows) {
          const vodId = String(raw.vod_id ?? '')
          if (!vodId || seen.has(vodId) || excluded.has(vodId)) continue
          const item = sourceSearchItem(source.key, raw as Record<string, unknown>, this.options.artwork)
          if (!item) continue
          seen.add(vodId)
          items.push(item)
        }
        return { sourceKey: source.key, sourceName: source.name, ms: Date.now() - asked, items }
      } catch (error) {
        errors.push({ source: source.name, message: error instanceof Error ? error.message : String(error) })
        return undefined
      }
    }, pool?.signal))
    const settled = await Promise.all(runs)
    const groups = settled.filter((entry): entry is SourceSearchGroup => entry !== undefined && entry.items.length > 0)
    groups.sort((a, b) => a.ms - b.ms)
    return { query: keyword, groups, errors, took: Date.now() - started }
  }

  private async searchCandidates(item: MediaItem, hints: WorkHints, pool?: RoutePool): Promise<Catalogue> {
    let successes = 0
    let defaultRulesError: Error | undefined
    type SearchSource = { source: PlaySource; rules: SourceRules }
    /** 这一轮因为冷却被跳过的片源，找不到任何结果时要再问它们一次。 */
    const owned = await this.ownedCandidate(item)
    checkRoutePool(pool)
    const cooling = new Map<string, SearchSource>()
    const ask = ({ source, rules }: SearchSource, queuedSignal?: AbortSignal, ignoreCircuit = false) => (isCustomSource(source) ? this.customLimiter : this.limiter).run(async () => {
      checkRoutePool(pool)
      const timeout = AbortSignal.timeout(this.options.searchTimeoutMs ?? 9000)
      const signal = queuedSignal ? AbortSignal.any([timeout, queuedSignal]) : timeout
      const circuit = ignoreCircuit ? undefined : this.failures.get(source.key)
      if (circuit && circuit.until > Date.now()) {
        cooling.set(source.key, { source, rules })
        throw new Error('片源冷却中')
      }
      const asked = Date.now()
      try {
        const found: Candidate[] = []
        const seen = new Set<string>()
        search: for (const term of workTerms(item.title, hints.aliases)) {
          for (let page = 1; page <= CATALOGUE_MAX_PAGES; page++) {
            const payload = isCustomSource(source) ? await readCustomCatalogue(source, readRoute, { wd: term, pg: String(page) }, signal, this.options.spiders ?? this.options.routes?.spiders)
              : await (async () => {
                const url = new URL(source.api); url.searchParams.set('ac', 'videolist'); url.searchParams.set('wd', term); url.searchParams.set('pg', String(page))
                return JSON.parse((await getText(url, { signal })).text) as { list?: RawVod[]; pagecount?: number }
              })()
            if (!Array.isArray(payload.list)) throw new Error('片源数据格式无效')
            successes++
            const matches = payload.list.filter(row => !source.excludedRecordIds?.includes(String(row.vod_id)) &&
              (matchRecord(item, row, hints) || (isCustomSource(source) && needsCustomDetail(item, row, hints.aliases))))
            for (const raw of matches.slice(0, 4)) {
              if (raw.vod_id == null || seen.has(String(raw.vod_id))) continue
              const id = String(raw.vod_id); seen.add(id)
              // List rows of some sources omit play URLs; the record itself is authoritative.
              let exact: RawVod | undefined = raw.vod_play_url ? raw : undefined
              if (isCustomSource(source)) {
                if (!exact || needsCustomDetail(item, raw, hints.aliases)) {
                  exact = await readCustomDetail(source, readRoute, raw, signal, this.options.spiders ?? this.options.routes?.spiders).catch(() => undefined)
                }
              } else if (!exact) {
                const detailUrl = new URL(source.api); detailUrl.searchParams.set('ac', 'videolist'); detailUrl.searchParams.set('ids', id)
                const detail = JSON.parse((await getText(detailUrl, { signal })).text) as { list?: RawVod[] }
                exact = detail.list?.find(row => String(row.vod_id) === id)
              }
              const match = exact && matchRecord(item, exact, hints)
              if (!exact || !match) continue
              const { range } = match
              const parsed = isCustomSource(source) ? customLines(source, exact) : parseLines(String(exact.vod_play_from ?? ''), String(exact.vod_play_url ?? ''))
              const lines = parsed.flatMap(line => range ? runOf(line, range) ?? [] : line)
              if (lines.length) found.push({ source, rules, vodId: id, lines, ms: Date.now() - asked, dubbed: titleKey(String(exact.vod_name)).dubbed,
                weak: Boolean(match.weak) || isCustomSource(source) && (!Number.parseInt(String(exact.vod_year ?? ''), 10) || !classifySourceType(exact.type_name ?? '')),
                ...(range ? { run: range.last - range.first + 1 } : {}) })
            }
            if (found.length) break search
            if (page >= Number(payload.pagecount ?? 1)) break
          }
        }
        checkRoutePool(pool)
        this.failures.delete(source.key)
        return found
      } catch (error) {
        checkRoutePool(pool)
        const before = this.failures.get(source.key)
        const count = (before?.count ?? 0) + 1
        // A source this network cannot reach has been gone all along: it is not waited for.
        this.failures.set(source.key, { count, until: count >= 3 ? Date.now() + 30000 : 0, since: unreachableHere(error) ? 0 : before?.since ?? Date.now() })
        this.options.onSourceFailure?.(source.key, 'search: ' + reason(error), Date.now() - asked)
        throw error
      }
    }, queuedSignal)
    const query = (sources: SearchSource[], ignoreCircuit = false) => {
      // Built-in catalogues share a short deadline. Imported repositories give each site
      // its full turn after acquiring a slot; changing routes cancels the waiting work.
      const timeout = AbortSignal.timeout(this.options.searchTimeoutMs ?? 9000)
      const signal = pool ? AbortSignal.any([timeout, pool.signal]) : timeout
      return sources.map(entry => ask(entry, isCustomSource(entry.source) ? pool?.signal : signal, ignoreCircuit))
    }
    const flat = (results: PromiseSettledResult<Candidate[]>[]) => results.flatMap(result => result.status === 'fulfilled' ? result.value : [])
    // 自家片源那条记录先放进来：它最快，也最可能是唯一能找到这部片子的一条。
    const got: Candidate[] = owned ? [owned] : []
    let first: Candidate[] | undefined
    let publishHead!: (items: Candidate[]) => void
    const head = new Promise<Candidate[]>(resolve => { publishHead = resolve })
    let timer: ReturnType<typeof setTimeout> | undefined
    let loadingDefaults = pool?.builtInEnabled !== false
    // A catalogue whose last search failed is not waited for at all once the work is found.
    const awaited = new Set<PlaySource>()
    const publish = () => {
      if (first || !got.length) return
      first = rank([...got])
      publishHead(first)
    }
    const settled = (source: PlaySource) => {
      awaited.delete(source)
      if (!loadingDefaults && !awaited.size) publish()
    }
    const search = (sources: PlaySource[], rules: SourceRules) => {
      const requests = sources.sort((a, b) => b.priority - a.priority).map(source => ({ source, rules }))
      for (const { source } of requests) if (!this.failures.has(source.key)) awaited.add(source)
      const asks = query(requests).map((answer, i) => answer.then(value => {
        if (!first && value.length) {
          got.push(...value)
          if (got.some(candidate => !candidate.weak)) timer ??= setTimeout(publish, this.options.searchGraceMs ?? SEARCH_GRACE_MS)
        }
        settled(requests[i]!.source)
        return value
      }, error => { settled(requests[i]!.source); throw error }))
      return Promise.allSettled(asks).then(results => results.map((result, i) => ({ ...requests[i]!, result })))
    }
    const searchDefault = async () => {
      if (!loadingDefaults) return []
      const rules = await this.loadDefaultRules().catch(error => {
        defaultRulesError = error instanceof Error ? error : new Error(extra.defaultSourcesUnavailable)
        return EMPTY_SOURCE_RULES
      })
      checkRoutePool(pool)
      loadingDefaults = false
      const answers = search(enabledSources(rules.sources), rules)
      if (!awaited.size) publish()
      return answers
    }
    const complete = Promise.all([search(enabledSources([], pool), EMPTY_SOURCE_RULES), searchDefault()]).then(async groups => {
      checkRoutePool(pool)
      const answers = groups.flat()
      let found = flat(answers.map(({ result }) => result))
      if (owned && !found.some(candidate => candidate.source.key === owned.source.key && candidate.vodId === owned.vodId)) found = [owned, ...found]
      if (found.length) return { items: first && got.length === found.length ? first : rank(found), defaultRulesError }

      // A catalogue can carry the only copy of the work. Give recent failures a second chance.
      let silent = answers.filter(({ result }) => result.status === 'rejected')
      const stumbled = silent.filter(({ source }) => {
        const failure = this.failures.get(source.key)
        return (failure?.count ?? 0) < 3 && failure?.since !== 0
      })
      if (stumbled.length) {
        await new Promise(resolve => setTimeout(resolve, this.options.requeryDelayMs ?? 1000))
        checkRoutePool(pool)
        const again = await Promise.allSettled(query(stumbled))
        checkRoutePool(pool)
        found = flat(again)
        silent = silent.filter(answer => { const at = stumbled.indexOf(answer); return at < 0 || again[at]!.status === 'rejected' })
      }
      if (!found.length && cooling.size) {
        // 冷却中的线路是被跳过的，并不等于它没有这部作品。之前一被跳过就报「未找到可用片源」，
        // 用户看着另一条线路明明有片却播不了。这里给它们一次最后的机会再下结论。
        checkRoutePool(pool)
        const last = await Promise.allSettled(query([...cooling.values()], true))
        checkRoutePool(pool)
        found = flat(last)
        if (found.length) return { items: rank(found), defaultRulesError }
      }
      if (!found.length) {
        if (defaultRulesError) throw defaultRulesError
        if (!answers.length) throw new Error(pool?.builtInEnabled === false ? extra.customRouteNoneEnabled : extra.sourceUnavailable)
        // A recently silent catalogue may carry the work. Wait for it again on the next lookup.
        const unanswered = silent.some(({ source }) => { const failure = this.failures.get(source.key); return !failure || Date.now() - failure.since < SOURCE_GONE_AFTER })
        if (!successes || unanswered) throw new Error(extra.unavailable)
      }
      return { items: rank(found), defaultRulesError }
    }).finally(() => clearTimeout(timer))
    return Promise.race([head.then(items => ({ items, complete })), complete])
  }
}

/**
 * The records that describe one work consistently, best first.
 * Exported for tests.
 */
export function rank<T extends { lines: Line[]; dubbed: boolean; weak: boolean; run?: number; source: { priority: number } }>(found: T[]): T[] {
  // Where the work was found as a run of its serial, the metadata source has said which
  // episodes it is. A record under the work's own title can list more (catalogues file the
  // next run with it), so it is cut to the same extent; a list without numbers cannot be compared.
  const run = Math.max(0, ...found.map(candidate => candidate.run ?? 0))
  const aligned = !run ? found : found.flatMap(candidate => {
    if (candidate.run) return candidate
    const lines = candidate.lines.flatMap(line => runOf(line, { name: '', first: 1, last: run }) ?? [])
    return lines.length ? { ...candidate, lines } : []
  })
  // A weakly identified record can be another cut of the work (an arc of the run under an alias)
  // or, rarely, another work of the same name, so it only stands in when nothing else was found.
  const candidates = aligned.some(candidate => !candidate.weak) ? aligned.filter(candidate => !candidate.weak) : aligned
  // Records named exactly like the work outrank alternative-language dubs of it.
  return candidates.sort((a, b) => Number(a.dubbed) - Number(b.dubbed) || b.source.priority - a.source.priority)
}
