import { randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { getText } from '../playback/network'
import type { LiveApi, LiveCatalogue, LiveChannelView, LiveSourceView, LiveStream } from '../../shared/api'
import type { LiveChannel } from '../../shared/live'
import {
  LiveCatalogueCache, LIVE_STATE_VERSION, loadLiveChannels, liveStreamOf, parseLiveState,
  seedLiveSources, serializeLiveState, type LiveSourceRecord, type LiveSourceState,
} from '../../shared/live-sources'

/**
 * Live TV on the desktop: the shared bookkeeping from `shared/live-sources` plus a JSON file.
 *
 * Playback addresses are handed to the renderer untouched. The desktop proxy exists to strip ads
 * from on-demand playlists and rewrites segments around that job, which is the wrong shape for a
 * live stream that must keep flowing; the IPTV lists this ships with need no request headers at
 * all, so a direct address is both simpler and closer to what the stream expects.
 */
export class DesktopLiveService implements LiveApi {
  private state: LiveSourceState = { version: LIVE_STATE_VERSION, sources: [], seededVersion: 0, attempted: [] }
  private ready: Promise<void> | undefined
  private writeQueue: Promise<void> = Promise.resolve()
  private readonly cache = new LiveCatalogueCache((source, signal) => this.channelsOf(source, signal))

  private readonly path: string
  private readonly relay: (url: string) => string
  private readonly image: (url: string) => string

  /**
   * @param relay makes an address the renderer is allowed to play; the content policy permits
   *   media only from the local server, so a raw IPTV address would be refused outright.
   * @param image the same for artwork.
   */
  constructor(path: string, relay: (url: string) => string, image: (url: string) => string) {
    this.path = path
    this.relay = relay
    this.image = image
  }

  private load(): Promise<void> {
    this.ready ??= (async () => {
      this.state = parseLiveState(await readFile(this.path, 'utf8').catch(() => null))
    })()
    return this.ready
  }

  private async commit(next: LiveSourceState): Promise<LiveSourceView[]> {
    this.state = next
    const text = serializeLiveState(next)
    this.writeQueue = this.writeQueue.then(async () => {
      const temporary = this.path + '.tmp'
      await writeFile(temporary, text, 'utf8')
      await rename(temporary, this.path)
    }).catch(() => { /* A failed write must not lose the in-memory list. */ })
    await this.writeQueue
    return this.views()
  }

  private views(): LiveSourceView[] {
    const activeId = this.state.activeId ?? this.state.sources.find(source => source.enabled)?.id
    return this.state.sources.map(source => ({
      id: source.id,
      name: source.name,
      url: source.url,
      channelCount: source.channelCount,
      groupCount: source.groupCount,
      enabled: source.enabled,
      active: source.id === activeId && source.enabled,
      builtin: Boolean(source.builtin),
    }))
  }

  private activeSource(sourceId?: string): LiveSourceRecord {
    const wanted = sourceId ? this.state.sources.find(source => source.id === sourceId && source.enabled) : undefined
    const source = wanted
      ?? this.state.sources.find(entry => entry.id === this.state.activeId && entry.enabled)
      ?? this.state.sources.find(entry => entry.enabled)
    if (!source) throw new Error('还没有直播源')
    return source
  }

  private async channelsOf(source: LiveSourceRecord, signal?: AbortSignal): Promise<LiveChannel[]> {
    try {
      const { channels, text } = await loadLiveChannels(source, url => fetchText(url), signal)
      await this.remember(source, channels, text)
      return channels
    } catch (error) {
      // The upstream is down but the last list worked: showing it beats showing nothing.
      if (source.rawText) {
        const fallback = await loadLiveChannels({ ...source, url: source.url }, async () => source.rawText!, signal).catch(() => null)
        if (fallback?.channels.length) return fallback.channels
      }
      throw error
    }
  }

  private async remember(source: LiveSourceRecord, channels: LiveChannel[], text: string): Promise<void> {
    const index = this.state.sources.findIndex(entry => entry.id === source.id)
    if (index < 0) return
    const groups = new Set(channels.map(channel => channel.group)).size
    const current = this.state.sources[index]!
    if (current.channelCount === channels.length && current.groupCount === groups && current.rawText === text) return
    const sources = [...this.state.sources]
    sources[index] = { ...current, channelCount: channels.length, groupCount: groups, rawText: text }
    await this.commit({ ...this.state, sources })
  }

  async sources(): Promise<LiveSourceView[]> {
    await this.load()
    return this.views()
  }

  async refresh(): Promise<LiveSourceView[]> {
    await this.load()
    const seeded = await seedLiveSources(this.state, url => fetchText(url), () => randomUUID())
    if (seeded.changed || seeded.state.seededVersion !== this.state.seededVersion) {
      await this.commit(seeded.state)
      this.cache.forget()
    }
    // A source whose channel count was recorded by an older seed may now be empty; the first
    // catalogue read repairs it, so refreshing counts here would only add latency.
    return this.views()
  }

  async add(name: string, url: string): Promise<LiveSourceView[]> {
    await this.load()
    const clean = url.trim()
    if (!/^https?:\/\//i.test(clean)) throw new Error('请填写 http(s) 开头的直播源地址')
    if (this.state.sources.some(source => source.url === clean)) throw new Error('该直播源已添加')
    if (this.state.sources.length >= 12) throw new Error('直播源已达上限（12 条），请先移除一条')
    const record: LiveSourceRecord = { id: randomUUID(), name: name.trim() || clean, url: clean, channelCount: 0, groupCount: 0, enabled: true }
    const source = { ...record }
    const channels = await this.channelsOf(source).catch(() => undefined)
    const next = channels
      ? { ...record, channelCount: channels.length, groupCount: new Set(channels.map(channel => channel.group)).size }
      : record
    return this.commit({
      ...this.state,
      sources: [...this.state.sources, next],
      activeId: this.state.activeId ?? next.id,
    })
  }

  async remove(id: string): Promise<LiveSourceView[]> {
    await this.load()
    const sources = this.state.sources.filter(source => source.id !== id)
    const activeId = this.state.activeId === id ? sources.find(source => source.enabled)?.id : this.state.activeId
    this.cache.forget(id)
    return this.commit({ ...this.state, sources, ...(activeId ? { activeId } : {}) })
  }

  async setEnabled(id: string, enabled: boolean): Promise<LiveSourceView[]> {
    await this.load()
    const sources = this.state.sources.map(source => source.id === id ? { ...source, enabled } : source)
    const active = this.state.activeId && sources.some(source => source.id === this.state.activeId && source.enabled)
      ? this.state.activeId
      : sources.find(source => source.enabled)?.id
    return this.commit({ ...this.state, sources, ...(active ? { activeId: active } : {}) })
  }

  async select(id: string): Promise<LiveSourceView[]> {
    await this.load()
    if (!this.state.sources.some(source => source.id === id)) throw new Error('直播源已删除')
    const sources = this.state.sources.map(source => source.id === id ? { ...source, enabled: true } : source)
    return this.commit({ ...this.state, sources, activeId: id })
  }

  async catalogue(sourceId?: string, refresh = false): Promise<LiveCatalogue> {
    await this.load()
    const source = this.activeSource(sourceId)
    const channels = await this.cache.channels(source, refresh)
    return catalogueOf(source, channels, this.image)
  }

  async stream(channelId: string, line?: number, sourceId?: string): Promise<LiveStream> {
    await this.load()
    const source = this.activeSource(sourceId)
    const channels = await this.cache.channels(source)
    const channel = channels.find(entry => entry.id === channelId)
    if (!channel) throw new Error('频道已不在该直播源中')
    const { url, line: chosen } = liveStreamOf(channel, line)
    return { url: this.relay(url), format: 'hls', ...(chosen.label ? { label: chosen.label } : {}) }
  }
}

export function catalogueOf(source: LiveSourceRecord, channels: LiveChannel[], image: (url: string) => string): LiveCatalogue {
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

async function fetchText(url: string): Promise<string> {
  const { text } = await getText(url, { timeoutMs: 15_000, headers: { Accept: '*/*', 'User-Agent': 'Lavf/60.0' } }, 8 * 1024 * 1024)
  return text
}
