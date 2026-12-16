import type { LiveApi, LiveCatalogue, LiveChannelView, LiveSourceView, LiveStream } from '../shared/api'
import { bundledLiveAsset, liveFormatOf, type LiveChannel } from '../shared/live'
import {
  activeSourceOf, LIVE_STATE_VERSION, LiveCatalogueCache, liveCatalogueOf, liveSourceViews, loadLiveChannels,
  liveStreamOf, parseLiveState, seedLiveSources, serializeLiveState, withSourceAdded, withSourceEnabled,
  withSourceLoaded, withSourceRemoved, withSourceSelected, type LiveSourceRecord, type LiveSourceState,
} from '../shared/live-sources'
import { proxyFetch, proxyImageUrl, proxyMediaUrl, storageRead, storageWrite } from './native-bridge'

const STORAGE_KEY = 'live-sources-v1'

/** Desktop and phone keep their own list; the manifest they seed from is the same file. */
function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  return [...bytes].map(value => value.toString(16).padStart(2, '0')).join('')
}

async function fetchText(url: string): Promise<string> {
  const asset = bundledLiveAsset(url)
  if (asset) {
    // 包里的清单：和页面同一个源，直接取，一个字节的网络都不需要。
    const response = await fetch('./resources/' + asset)
    if (!response.ok) throw new Error('内置直播清单读取失败 HTTP ' + response.status)
    return response.text()
  }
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
    return liveSourceViews(this.state)
  }

  private activeSource(sourceId?: string): LiveSourceRecord {
    const source = activeSourceOf(this.state, sourceId)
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
    const next = withSourceLoaded(this.state, source.id, channels, text)
    if (next !== this.state) await this.commit(next)
  }

  async sources(): Promise<LiveSourceView[]> {
    await this.load()
    return liveSourceViews(this.state)
  }

  async refresh(): Promise<LiveSourceView[]> {
    await this.load()
    // 手机上 GitHub 基本拉不动，包里那份就是第一次启动能不能看到台的全部指望。
    const seeded = await seedLiveSources(this.state, fetchText, newId, async () => {
      const response = await fetch('./resources/live-sources.json')
      if (!response.ok) throw new Error('内置直播源清单 HTTP ' + response.status)
      return response.text()
    })
    if (seeded.changed || seeded.state.seededVersion !== this.state.seededVersion) {
      await this.commit(seeded.state)
      this.cache.forget()
    }
    return liveSourceViews(this.state)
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
    return this.commit(withSourceAdded(this.state, next))
  }

  async remove(id: string): Promise<LiveSourceView[]> {
    await this.load()
    this.cache.forget(id)
    return this.commit(withSourceRemoved(this.state, id))
  }

  async setEnabled(id: string, enabled: boolean): Promise<LiveSourceView[]> {
    await this.load()
    return this.commit(withSourceEnabled(this.state, id, enabled))
  }

  async select(id: string): Promise<LiveSourceView[]> {
    await this.load()
    if (!this.state.sources.some(source => source.id === id)) throw new Error('直播源已删除')
    return this.commit(withSourceSelected(this.state, id))
  }

  async catalogue(sourceId?: string, refresh = false): Promise<LiveCatalogue> {
    await this.load()
    const source = this.activeSource(sourceId)
    const channels = await this.cache.channels(source, refresh)
    return liveCatalogueOf(source, channels, url => proxyImageUrl(url) ?? '')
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
    return { url: proxied, format: liveFormatOf(url), ...(chosen.label ? { label: chosen.label } : {}) }
  }
}
