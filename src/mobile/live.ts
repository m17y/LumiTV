import type { LiveApi, LiveCatalogue, LiveChannelView, LiveSourceView, LiveStream } from '../shared/api'
import type { LiveChannel } from '../shared/live'
import {
  LIVE_STATE_VERSION, LiveCatalogueCache, loadLiveChannels, liveStreamOf, parseLiveState,
  seedLiveSources, serializeLiveState, type LiveSourceRecord, type LiveSourceState,
} from '../shared/live-sources'
import { proxyFetch, proxyImageUrl, proxyMediaUrl, storageRead, storageWrite } from './native-bridge'

const STORAGE_KEY = 'live-sources-v1'

/** Desktop and phone keep their own list; the manifest they seed from is the same file. */
function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  return [...bytes].map(value => value.toString(16).padStart(2, '0')).join('')
}

async function fetchText(url: string): Promise<string> {
  const result = await proxyFetch(url, { timeoutMs: 15_000, publicOnly: true })
  return result.text
}

/**
 * Live TV in the browser-clean runtime.
 *
 * Unlike the desktop, every address goes through the shell's byte proxy: a WKWebView has no way
 * to attach a Referer to a media request, and many IPTV lines require one. The proxy is a plain
 * pass-through here — it is not the on-demand pipeline and does not rewrite playlists.
 */
export class MobileLiveService implements LiveApi {
  private state: LiveSourceState = { version: LIVE_STATE_VERSION, sources: [], seededVersion: 0, attempted: [] }
  private ready: Promise<void> | undefined
  private readonly cache = new LiveCatalogueCache((source, signal) => this.channelsOf(source, signal))

  private load(): Promise<void> {
    this.ready ??= (async () => {
      const stored = await storageRead(STORAGE_KEY).catch(() => null)
      this.state = parseLiveState(stored)
    })()
    return this.ready
  }

  private async commit(next: LiveSourceState): Promise<LiveSourceView[]> {
    this.state = next
    await storageWrite(STORAGE_KEY, serializeLiveState(next)).catch(() => { /* keep the in-memory list */ })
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
      const { channels, text } = await loadLiveChannels(source, fetchText, signal)
      await this.remember(source, channels, text)
      return channels
    } catch (error) {
      if (source.rawText) {
        const fallback = await loadLiveChannels(source, async () => source.rawText!, signal).catch(() => null)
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
    const seeded = await seedLiveSources(this.state, fetchText, newId)
    if (seeded.changed || seeded.state.seededVersion !== this.state.seededVersion) {
      await this.commit(seeded.state)
      this.cache.forget()
    }
    return this.views()
  }

  async add(name: string, url: string): Promise<LiveSourceView[]> {
    await this.load()
    const clean = url.trim()
    if (!/^https?:\/\//i.test(clean)) throw new Error('请填写 http(s) 开头的直播源地址')
    if (this.state.sources.some(source => source.url === clean)) throw new Error('该直播源已添加')
    if (this.state.sources.length >= 12) throw new Error('直播源已达上限（12 条），请先移除一条')
    const record: LiveSourceRecord = { id: newId(), name: name.trim() || clean, url: clean, channelCount: 0, groupCount: 0, enabled: true }
    const channels = await this.channelsOf(record).catch(() => undefined)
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
    const counts = new Map<string, number>()
    for (const channel of channels) counts.set(channel.group, (counts.get(channel.group) ?? 0) + 1)
    const views: LiveChannelView[] = channels.map(channel => ({
      id: channel.id,
      name: channel.name,
      group: channel.group,
      logo: proxyImageUrl(channel.logo) ?? '',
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

  async stream(channelId: string, line?: number, sourceId?: string): Promise<LiveStream> {
    await this.load()
    const source = this.activeSource(sourceId)
    const channels = await this.cache.channels(source)
    const channel = channels.find(entry => entry.id === channelId)
    if (!channel) throw new Error('频道已不在该直播源中')
    const { url, line: chosen } = liveStreamOf(channel, line)
    const proxied = proxyMediaUrl(url, chosen.referer || undefined, {
      ...chosen.headers,
      ...(chosen.userAgent ? { 'User-Agent': chosen.userAgent } : {}),
    })
    return { url: proxied, format: /\.m3u8(\?|$)/i.test(url) || /\/hls\//i.test(url) ? 'hls' : 'mp4', ...(chosen.label ? { label: chosen.label } : {}) }
  }
}
