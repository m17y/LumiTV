import type { DataSource, HistoryEntry, HomeFeed, MediaItem, Page, Person, Playback, Quality, Settings, UserState } from '../contract/types'
import type { AlignInput, AlignmentResult, SourceHealthSnapshot } from './rules/types'
import type { ResolvedAlignmentConfig, ResolvedBudgetConfig, ResolvedBufferConfig } from './rules/config'
import type { DanmuCandidateSummary, DanmuFetchResult, DanmuPlatform, DanmuTuple } from '../main/danmu/types'
import type { CustomRoutesApi } from './custom-routes'
import type { SourceSearchResult } from './source-search'
import type { NetProbeOptions, NetSample } from './netmeter'
import type { HongguoDetail, HongguoEpisode, HongguoList, HongguoPlayback } from './hongguo'

export type { DanmuCandidateSummary, DanmuFetchResult, DanmuPlatform, DanmuTuple }
export type { NetProbeOptions, NetSample } from './netmeter'
export type { HongguoDetail, HongguoEpisode, HongguoKind, HongguoList, HongguoPlayback, HongguoSeries } from './hongguo'
export type { SourceSearchGroup, SourceSearchResult } from './source-search'
export type DesktopPlatform = 'win32' | 'darwin' | 'linux'
export type MobilePlatform = 'ios' | 'ipados' | 'android'
export type AppPlatform = DesktopPlatform | MobilePlatform
export interface DanmuRequestInput {
  id: string
  episode: number
  episodeTitle?: string
  keyword?: string
  platform?: DanmuPlatform
  candidateId?: string
  requestKey?: string
}

export type Availability = Pick<MediaItem, 'episodes' | 'episodeNumbers' | 'episodeTitles' | 'episodeKeys'>
/** One of the people on a title's page. With an `id` their works can be listed; `photo` is absent when there is none. */
export type Credit = Person & { id?: string; photo?: string }
/**
 * A title as its detail page shows it. `people` are the few Douban puts on the title's own page
 * (directors, leading actors, heads of other departments), in its order; `cast` are the actors among them.
 */
export type Detail = MediaItem & { people?: Credit[] }
export type PersonInfo = { id: string; name: string; photo?: string }
/**
 * One route in the picker. `ms` is how long it took to answer for this work (absent when it was
 * never asked), and `carries` is false for a route that answered without this episode.
 */
export type PlaySourceLine = { key: string; name: string; ms?: number; carries?: boolean }
/** The sources that carry an episode, best first, and the one it is playing from. */
export type PlaySources = { current?: string; list: PlaySourceLine[]; all?: PlaySourceLine[] }
export type WindowState = { maximized: boolean; fullscreen: boolean }
export type StateAction =
  | { type: 'favorite'; id: string }
  | { type: 'favorite:remove'; id: string }
  | { type: 'history:record'; entry: HistoryEntry }
  | { type: 'history:remove'; id: string }
  | { type: 'history:restore'; entry: HistoryEntry }
  | { type: 'history:clear' }
  | { type: 'search:add'; query: string }
  | { type: 'search:clear' }
  | { type: 'settings'; patch: Partial<Settings> }
export type UpdateResult = { status: 'current' | 'available'; version: string; canOpenReleases?: boolean; canDownload?: boolean } | { status: 'unpublished' }
export type UpdateDownloadProgress = { transferred: number; total: number }
export type AppNotice = { code: string; message: string }
export type LibraryFailure = { id: string; code: string }
export type LibraryPage = Page<MediaItem> & { failures: LibraryFailure[]; pending: string[] }
export type SearchResults = { items: MediaItem[]; warning?: { code: string; message: string } }
export type StateRecovery = { needed: boolean; canRestore: boolean; canExport?: boolean }
export type PlaybackRuntimeRules = { alignment: ResolvedAlignmentConfig; buffer: ResolvedBufferConfig; budget: ResolvedBudgetConfig }
export type CastDevice = { id: string; name: string }
export type CastSession = { id: string; name: string; position: number; paused: boolean; stopped: boolean; resumed?: boolean }
export type CastMedia = Pick<Playback, 'url' | 'format'>
export type MobileCast = {
  kind: 'dlna'
  discover(): Promise<CastDevice[]>
  start(input: CastMedia & { deviceId: string; title: string; position: number }): Promise<CastSession>
  control(id: string, action: 'play' | 'pause' | 'status' | 'stop'): Promise<CastSession>
} | {
  kind: 'airplay'
  prepare(input: CastMedia): Promise<{ id: string; url: string }>
  stop(id: string): Promise<void>
}

export type LiveSourceView = {
  id: string
  name: string
  url: string
  channelCount: number
  groupCount: number
  enabled: boolean
  active: boolean
  /** Seeded by the app rather than added by the viewer. */
  builtin: boolean
}

export type LiveChannelView = { id: string; name: string; group: string; logo: string; number: number; lineCount: number }

export type LiveCatalogue = {
  sourceId: string
  sourceName: string
  groups: { name: string; count: number }[]
  channels: LiveChannelView[]
}

/** An address the current client can hand to a video element as-is. */
export type LiveStream = { url: string; format: 'hls' | 'mp4'; label?: string }

export interface LiveApi {
  sources(): Promise<LiveSourceView[]>
  /** Seeds the built-in sources and refreshes the channel counts of what is already there. */
  refresh(): Promise<LiveSourceView[]>
  add(name: string, url: string): Promise<LiveSourceView[]>
  remove(id: string): Promise<LiveSourceView[]>
  setEnabled(id: string, enabled: boolean): Promise<LiveSourceView[]>
  select(id: string): Promise<LiveSourceView[]>
  /** Another source is chosen by its id; a stale id falls back to the active source. */
  catalogue(sourceId?: string, refresh?: boolean): Promise<LiveCatalogue>
  stream(channelId: string, line?: number, sourceId?: string): Promise<LiveStream>
}

/**
 * 红果短剧的目录。数据来自官方网页版（hongguoduanju.com），不需要签名；
 * App 接口那套取流要 X-Gorgon / X-Argus 签名，未签名一律回空，所以这里只有
 * 「目录 + 简介 + 前几集试看」，看全集要去官方客户端。
 */
export interface HongguoApi {
  /** 一页目录；kind 是网页上的分类段（real-drama / comic-drama / ai-drama）。 */
  list(kind: string, page?: number): Promise<HongguoList>
  detail(seriesId: string): Promise<HongguoDetail>
  /** 打开红果官网那一部剧的页面——网页版给不了的整集，只能去官方那边看。 */
  open(seriesId?: string): Promise<void>
  /**
   * 实验开关：走红果 App 的签名接口，拿全集分集表（桌面 / 手机 / 平板）。
   */
  episodes?(seriesId: string): Promise<HongguoEpisode[]>
  /** 实验开关：取流并在本地解密一集，返回本机可播的地址（只在这台设备上）。 */
  play?(seriesId: string, episode: number): Promise<HongguoPlayback>
}

export interface LumiBridge {
  cast?: MobileCast
  routes: CustomRoutesApi
  /** 红果短剧栏目；手机端和桌面端都有。 */
  hongguo?: HongguoApi
  data: Omit<DataSource, 'detail'> & {
    detail(id: string): Promise<Detail>
    /** Primary verified metadata, without waiting for optional credits and photos. */
    subject(id: string): Promise<MediaItem>
    libraryPage(ids: string[], cursor?: string, request?: string, cachedOnly?: boolean): Promise<LibraryPage>
    cancelLibrary(request: string): Promise<void>
    searchResults?(query: string): Promise<SearchResults>
    /** Catalogue-derived search terms for local initials completion; no film metadata. */
    titleHints(query: string): Promise<string[]>
    person(id: string): Promise<PersonInfo>
    /** Everything the person worked on, best rated first, a page at a time. */
    personWorks(id: string, cursor?: string): Promise<Page<MediaItem>>
    availability(id: string, preferredEpisode?: number, episodeKey?: string): Promise<Availability>
    retryPlayback(id: string, episode: number, quality?: Quality, failure?: 'probe' | 'stall'): Promise<Playback>
    /** Which sources carry the episode; the player offers them when there is more than one. */
    sources(id: string, episode: number, episodeKey?: string): Promise<PlaySources>
    /** 关键词直接问每条线路，不经过豆瓣条目。 */
    sourceSearch?(query: string): Promise<SourceSearchResult>
    playbackRules(): Promise<PlaybackRuntimeRules>
    prepareSwitch(id: string, episode: number, options: { quality: Quality; retry?: boolean; userRetry?: boolean; failure?: 'probe' | 'stall'; from?: string; episodeKey?: string; failedCandidates?: string[] }): Promise<Playback>
    acceptSwitch(id: string, episode: number, selectionId: number, episodeKey?: string): Promise<boolean>
    /** Layered time alignment for a source switch. The renderer supplies frame scores, never thresholds. */
    align(input: AlignInput): Promise<AlignmentResult>
    /** The episode from the one source the viewer picked. */
    playbackFrom(id: string, episode: number, source: string, quality?: Quality): Promise<Playback>
    /** A home feed read after the one `home()` answered with, when it differs. */
    onHome(listener: (feed: HomeFeed) => void): () => void
    onCatalogueUpdate(listener: (id: string) => void): () => void
  }
  sources: {
    /** Read-only source health snapshot; no addresses, cookies or samples. */
    health(workId?: string): Promise<SourceHealthSnapshot>
    observe(sourceKey: string, playSeconds: number, stallSeconds: number): Promise<void>
  }
  danmu: {
    fetch(input: DanmuRequestInput): Promise<DanmuFetchResult>
    cancel(requestKey?: string): Promise<void>
  }
  /** 播放器右下角那个读数：量一次这条线路，量不到就是 null。 */
  netmeter: {
    probe(url: string, options?: NetProbeOptions): Promise<NetSample | null>
  }
  /** Live TV: the playlist list, the channels in it, and one address to play. */
  live: LiveApi
  user: {
    get(): Promise<UserState>
    dispatch(action: StateAction): Promise<UserState>
    subscribe(listener: (state: UserState) => void): () => void
    recovery(): Promise<StateRecovery>
    recover(restoreBackup: boolean): Promise<UserState>
    exportRecovery(): Promise<{ status: 'saved' | 'cancelled' }>
  }
  window: {
    minimize(): Promise<void>
    maximize(): Promise<void>
    close(): Promise<void>
    /** 手机/平板：第二个参数决定全屏后锁竖屏还是横屏；不传按各端原有默认。 */
    fullscreen(value: boolean, orientation?: 'portrait' | 'landscape'): Promise<void>
    getState(): Promise<WindowState>
    subscribe(listener: (state: WindowState) => void): () => void
  }
  app: {
    platform: AppPlatform
    info(): Promise<{ version: string; platform: AppPlatform; arch: string }>
    checkUpdate(): Promise<UpdateResult>
    downloadUpdate(): Promise<boolean>
    installUpdate(): Promise<void>
    onUpdateProgress(listener: (progress: UpdateDownloadProgress) => void): () => void
    openReleases(): Promise<void>
    /** Copies the in-app network log to the system clipboard. Mobile shells only. */
    copyDiagnostics?(): Promise<void>
    subscribe(listener: (notice: AppNotice) => void): () => void
    onBeforeClose(listener: () => void | Promise<void>): () => void
  }
}
declare global {
  interface Window {
    lumi: LumiBridge
    __lumiHandleBack?: () => 'handled' | 'back' | 'exit' | 'default'
  }
}
