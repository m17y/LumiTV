import { parseLivePlaylist, parseLiveSourceManifest, splitPipeHeaders, type LiveChannel, type LiveStreamLine } from './live'
import type { LiveCatalogue, LiveChannelView, LiveSourceView } from './api'
import { LIVE_SOURCES_URLS } from './brand'
import { firstAnswer } from './first-answer'

/**
 * Live source bookkeeping shared by the desktop and mobile clients.
 *
 * Both clients need the same four things — keep a list of playlists, seed the built-in ones,
 * turn a playlist into channels, and hand the player one address — and only the storage and the
 * HTTP channel differ. Those are injected, so this file holds the behaviour once and the two
 * platforms stay in step: a fix here cannot land on the desktop and miss the phone.
 */

export interface LiveSourceRecord {
  id: string
  name: string
  url: string
  /** Playlist text kept after the first successful fetch, so a dead upstream is not fatal. */
  rawText?: string
  channelCount: number
  groupCount: number
  /** Set for sources this app seeded itself, so they can be told apart from ones the user added. */
  builtin?: string
  enabled: boolean
}

export interface LiveSourceState {
  version: number
  sources: LiveSourceRecord[]
  activeId?: string
  /** Manifest version already seeded, and every URL already tried (a tombstone for deletions). */
  seededVersion: number
  attempted: string[]
}

export type LiveFetch = (url: string) => Promise<string>

export interface LiveStorage {
  read(): Promise<string | null>
  write(text: string): Promise<void>
}

export const LIVE_STATE_VERSION = 1

export const EMPTY_LIVE_STATE: LiveSourceState = { version: LIVE_STATE_VERSION, sources: [], seededVersion: 0, attempted: [] }

const MAX_SOURCES = 12
const MAX_PLAYLIST_BYTES = 8 * 1024 * 1024

/** Reads a stored state, keeping whatever still makes sense and dropping the rest. */
export function parseLiveState(text: string | null): LiveSourceState {
  if (!text) return { ...EMPTY_LIVE_STATE }
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch {
    return { ...EMPTY_LIVE_STATE }
  }
  if (!root || typeof root !== 'object') return { ...EMPTY_LIVE_STATE }
  const raw = root as Record<string, unknown>
  const sources: LiveSourceRecord[] = []
  for (const entry of Array.isArray(raw.sources) ? raw.sources : []) {
    if (!entry || typeof entry !== 'object') continue
    const row = entry as Record<string, unknown>
    const id = typeof row.id === 'string' ? row.id : ''
    const url = typeof row.url === 'string' ? row.url : ''
    if (!id) continue
    const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : url || '直播源'
    sources.push({
      id,
      name,
      url,
      ...(typeof row.rawText === 'string' && row.rawText ? { rawText: row.rawText } : {}),
      channelCount: nonNegative(row.channelCount),
      groupCount: nonNegative(row.groupCount),
      ...(typeof row.builtin === 'string' && row.builtin ? { builtin: row.builtin } : {}),
      enabled: row.enabled !== false,
    })
    if (sources.length >= MAX_SOURCES) break
  }
  const activeId = typeof raw.activeId === 'string' && sources.some(source => source.id === raw.activeId && source.enabled)
    ? raw.activeId as string
    : sources.find(source => source.enabled)?.id
  return {
    version: LIVE_STATE_VERSION,
    sources,
    ...(activeId ? { activeId } : {}),
    seededVersion: nonNegative(raw.seededVersion),
    attempted: (Array.isArray(raw.attempted) ? raw.attempted : []).filter((url): url is string => typeof url === 'string'),
  }
}

export function serializeLiveState(state: LiveSourceState): string {
  return JSON.stringify({
    version: LIVE_STATE_VERSION,
    sources: state.sources.map(source => ({
      id: source.id,
      name: source.name,
      url: source.url,
      ...(source.rawText ? { rawText: source.rawText } : {}),
      channelCount: source.channelCount,
      groupCount: source.groupCount,
      ...(source.builtin ? { builtin: source.builtin } : {}),
      enabled: source.enabled,
    })),
    ...(state.activeId ? { activeId: state.activeId } : {}),
    seededVersion: state.seededVersion,
    attempted: state.attempted,
  })
}

function nonNegative(value: unknown): number {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0
}

/** The playlist behind a source, fetched once and then reused when the upstream goes quiet. */
export type LiveLoader = (source: LiveSourceRecord, signal?: AbortSignal) => Promise<string>

/**
 * Channels for one source, cached per source id.
 *
 * A live list is fetched again only when the caller asks for it or the first attempt produced
 * nothing usable, because a channel list changes slowly and refetching on every screen enter
 * costs a second of the viewer's time for no benefit.
 */
export class LiveCatalogueCache {
  private readonly entries = new Map<string, Promise<LiveChannel[]>>()
  private readonly load: (source: LiveSourceRecord, signal?: AbortSignal) => Promise<LiveChannel[]>

  constructor(load: (source: LiveSourceRecord, signal?: AbortSignal) => Promise<LiveChannel[]>) { this.load = load }

  channels(source: LiveSourceRecord, refresh = false, signal?: AbortSignal): Promise<LiveChannel[]> {
    const cached = this.entries.get(source.id)
    if (cached && !refresh) return cached
    const pending = this.load(source, signal)
    this.entries.set(source.id, pending)
    // A failed load must not be remembered, or the source stays broken until the app restarts.
    pending.catch(() => { if (this.entries.get(source.id) === pending) this.entries.delete(source.id) })
    return pending
  }

  forget(id?: string): void {
    if (id) this.entries.delete(id)
    else this.entries.clear()
  }
}

/** Fetches a playlist and turns it into channels, refusing anything that is not a live list. */
export async function loadLiveChannels(
  source: LiveSourceRecord,
  fetchText: LiveFetch,
  signal?: AbortSignal,
): Promise<{ channels: LiveChannel[]; text: string }> {
  signal?.throwIfAborted()
  const text = await fetchText(source.url)
  signal?.throwIfAborted()
  if (text.length > MAX_PLAYLIST_BYTES) throw new Error('直播源清单过大')
  const playlist = parseLivePlaylist(text, source.url)
  if (!playlist.channels.length) throw new Error('未解析到直播频道，请检查直播源格式')
  return { channels: playlist.channels, text }
}

/** One address for a channel, with the headers the playlist asked for. */
export function liveStreamOf(channel: LiveChannel, line?: number): { url: string; line: LiveStreamLine; index: number } {
  if (!channel.lines.length) throw new Error('该频道没有可用线路')
  const index = Number.isInteger(line) && line! >= 0 && line! < channel.lines.length ? line! : 0
  const chosen = channel.lines[index]!
  const { url } = splitPipeHeaders(chosen.url)
  if (!url) throw new Error('该频道没有可用线路')
  return { url, line: chosen, index }
}

/**
 * Adds the built-in sources the manifest lists, once per manifest version.
 *
 * Both rules that look odd here are what keep a user in charge: a URL that was already tried is
 * never tried again (so a deleted source stays deleted), and a source whose URL is already
 * present is skipped outright (so re-seeding never duplicates).
 */
export async function seedLiveSources(
  state: LiveSourceState,
  fetchText: LiveFetch,
  newId: () => string,
  bundled?: () => Promise<string>,
): Promise<{ state: LiveSourceState; changed: boolean }> {
  // GitHub 拉不到（国内很常见）时退回包里那份，否则直播页在第一次启动就是空的。
  // 两份都拿到时取 version 大的：CDN 对 @main 有长达十几小时的缓存，刚加进清单的源
  // 常常在远端还是旧版本，只看远端会让新源晚半天才出现。
  const [remote, local] = await Promise.all([
    fetchManifest(fetchText),
    bundled ? bundled().catch(() => null) : Promise.resolve(null),
  ])
  const manifestText = newerLiveManifest(remote, local)
  if (!manifestText) return { state, changed: false }
  return applyLiveManifest(state, manifestText, fetchText, newId)
}

function liveManifestVersion(text: string | null): number {
  if (!text) return -1
  try {
    return parseLiveSourceManifest(text).version
  } catch {
    return -1
  }
}

/** 两份清单都在手时用哪份：版本大的那份，版本一样就用远端的（它更新得比发版快）。 */
export function newerLiveManifest(remote: string | null, local: string | null): string | null {
  if (!remote) return local
  if (!local) return remote
  return liveManifestVersion(local) > liveManifestVersion(remote) ? local : remote
}

/** The seeding step itself, given a manifest already in hand. */
export async function applyLiveManifest(
  state: LiveSourceState,
  manifestText: string,
  fetchText: LiveFetch,
  newId: () => string,
): Promise<{ state: LiveSourceState; changed: boolean }> {
  let manifest
  try {
    manifest = parseLiveSourceManifest(manifestText)
  } catch {
    return { state, changed: false }
  }
  if (manifest.version <= state.seededVersion) return { state, changed: false }

  const known = new Set(state.sources.map(source => source.url))
  const attempted = new Set(state.attempted)
  const sources = [...state.sources]
  let changed = false
  /** 清单这次新加的「推荐档」；老用户的列表里是上一版挑的源，有了它才会跟着换。 */
  let promoted: string | undefined
  for (const spec of manifest.sources) {
    if (!spec.enabled) continue
    if (spec.urls.some(url => known.has(url))) continue
    if (spec.urls.every(url => attempted.has(url))) continue
    for (const url of spec.urls) {
      if (attempted.has(url) || known.has(url)) continue
      attempted.add(url)
      try {
        const { channels, text } = await loadLiveChannels({ id: '', name: spec.name, url, channelCount: 0, groupCount: 0, enabled: true }, fetchText)
        const playlist = parseLivePlaylist(text, url)
        sources.push({
          id: newId(),
          name: spec.name,
          url,
          rawText: text,
          channelCount: channels.length,
          groupCount: playlist.groups.length,
          builtin: spec.key,
          enabled: true,
        })
        known.add(url)
        changed = true
        if (spec.fallback) promoted = sources[sources.length - 1]!.id
        break
      } catch {
        // Try the next mirror; a dead one must not cost the viewer the whole list.
      }
    }
  }
  // 清单里删掉的内置源要跟着消失，否则老用户会一直留着一条「已经不该存在」的线路。
  // 只动 builtin 源：用户自己加的、以及从内置源改出来的，都不在这个 key 集合里。
  const liveKeys = new Set(manifest.sources.filter(spec => spec.enabled).map(spec => spec.key))
  const kept = sources.filter(source => !source.builtin || liveKeys.has(source.builtin))
  if (kept.length !== sources.length) changed = true

  const activeId = promoted && kept.some(source => source.id === promoted && source.enabled)
    ? promoted
    : kept.some(source => source.id === state.activeId && source.enabled)
      ? state.activeId
      : kept.find(source => source.enabled)?.id
  return {
    state: {
      ...state,
      sources: kept,
      ...(activeId ? { activeId } : {}),
      seededVersion: manifest.version,
      attempted: [...attempted],
    },
    changed,
  }
}

async function fetchManifest(fetchText: LiveFetch): Promise<string | null> {
  // 与片源清单一样同时问所有镜像：顺序试在最慢的那个上白等两三个超时。
  return firstAnswer(LIVE_SOURCES_URLS, async url => {
    const text = await fetchText(url)
    // 只有能解析成直播清单的回答才算数：代理返回的 200 错误页要输给别的镜像。
    if (!bundledLiveManifest(text)) throw new Error('invalid live manifest')
    return text
  }).catch(() => null)
}

/** The bundled manifest, read through the same parser so both paths agree on what is valid. */
export function bundledLiveManifest(text: string): { version: number; sources: ReturnType<typeof parseLiveSourceManifest>['sources'] } | null {
  try {
    return parseLiveSourceManifest(text)
  } catch {
    return null
  }
}

/** The active source, or the first one that is switched on. */
export function activeSourceOf(state: LiveSourceState, wanted?: string): LiveSourceRecord | undefined {
  const picked = wanted ? state.sources.find(source => source.id === wanted && source.enabled) : undefined
  return picked
    ?? state.sources.find(source => source.id === state.activeId && source.enabled)
    ?? state.sources.find(source => source.enabled)
}

/** What the list looks like to a client: the active flag is derived, never stored. */
export function liveSourceViews(state: LiveSourceState): LiveSourceView[] {
  const active = activeSourceOf(state)
  return state.sources.map(source => ({
    id: source.id,
    name: source.name,
    url: source.url,
    channelCount: source.channelCount,
    groupCount: source.groupCount,
    enabled: source.enabled,
    active: source.id === active?.id,
    builtin: Boolean(source.builtin),
  }))
}

/** The list operations both clients share. Each returns a new state; none of them writes. */
export function withSourceAdded(state: LiveSourceState, source: LiveSourceRecord): LiveSourceState {
  const activeId = activeSourceOf(state)?.id ?? source.id
  return { ...state, sources: [...state.sources, source], activeId }
}

export function withSourceRemoved(state: LiveSourceState, id: string): LiveSourceState {
  const sources = state.sources.filter(source => source.id !== id)
  return { ...state, sources, activeId: activeSourceOf({ ...state, sources })?.id }
}

export function withSourceEnabled(state: LiveSourceState, id: string, enabled: boolean): LiveSourceState {
  const sources = state.sources.map(source => source.id === id ? { ...source, enabled } : source)
  return { ...state, sources, activeId: activeSourceOf({ ...state, sources })?.id }
}

/** Choosing a source switches it back on: picking a stopped one obviously means "use this". */
export function withSourceSelected(state: LiveSourceState, id: string): LiveSourceState {
  const sources = state.sources.map(source => source.id === id ? { ...source, enabled: true } : source)
  return { ...state, sources, activeId: id }
}

/** Channel counts and the kept playlist text, recorded after a fetch. */
export function withSourceLoaded(state: LiveSourceState, id: string, channels: LiveChannel[], text: string): LiveSourceState {
  const index = state.sources.findIndex(source => source.id === id)
  if (index < 0) return state
  const current = state.sources[index]!
  const groups = new Set(channels.map(channel => channel.group)).size
  if (current.channelCount === channels.length && current.groupCount === groups && current.rawText === text) return state
  const sources = [...state.sources]
  sources[index] = { ...current, channelCount: channels.length, groupCount: groups, rawText: text }
  return { ...state, sources }
}

/** The catalogue a client renders, with logos already pointed at whatever can load them. */
export function liveCatalogueOf(
  source: LiveSourceRecord,
  channels: LiveChannel[],
  image: (url: string) => string,
): LiveCatalogue {
  const counts = new Map<string, number>()
  for (const channel of channels) counts.set(channel.group, (counts.get(channel.group) ?? 0) + 1)
  const views: LiveChannelView[] = channels.map(channel => ({
    id: channel.id,
    name: channel.name,
    group: channel.group,
    logo: channel.logo ? image(channel.logo) : '',
    number: channel.number,
    lineCount: channel.lines.length,
  }))
  return {
    sourceId: source.id,
    sourceName: source.name,
    groups: [...counts].map(([name, count]) => ({ name, count })),
    channels: views,
  }
}
