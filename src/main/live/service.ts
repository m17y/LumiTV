import { randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { getText } from '../playback/network'
import type { LiveApi, LiveCatalogue, LiveChannelView, LiveSourceView, LiveStream } from '../../shared/api'
import { bundledLiveAsset, liveFormatOf, type LiveChannel } from '../../shared/live'
import {
  activeSourceOf, LiveCatalogueCache, LIVE_STATE_VERSION, liveCatalogueOf, liveSourceViews, loadLiveChannels,
  liveStreamOf, parseLiveState, seedLiveSources, serializeLiveState, withSourceAdded, withSourceEnabled,
  withSourceLoaded, withSourceRemoved, withSourceSelected, type LiveSourceRecord, type LiveSourceState,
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
  /** 包里那份清单的路径，GitHub 拉不到时用它把内置源种上。 */
  private readonly bundled: string | undefined

  /**
   * @param relay makes an address the renderer is allowed to play; the content policy permits
   *   media only from the local server, so a raw IPTV address would be refused outright.
   * @param image the same for artwork.
   */
  constructor(path: string, relay: (url: string) => string, image: (url: string) => string, bundled?: string) {
    this.path = path
    this.relay = relay
    this.image = image
    this.bundled = bundled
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
    return liveSourceViews(this.state)
  }

  private activeSource(sourceId?: string): LiveSourceRecord {
    const source = activeSourceOf(this.state, sourceId)
    if (!source) throw new Error('还没有直播源')
    return source
  }

  private async channelsOf(source: LiveSourceRecord, signal?: AbortSignal): Promise<LiveChannel[]> {
    try {
      const { channels, text } = await loadLiveChannels(source, url => this.readText(url), signal)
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
    const next = withSourceLoaded(this.state, source.id, channels, text)
    if (next !== this.state) await this.commit(next)
  }

  async sources(): Promise<LiveSourceView[]> {
    await this.load()
    return liveSourceViews(this.state)
  }

  /** 包里那份清单；读不到就当没有，不该让刷新整个失败。 */
  private readonly readBundled = async (): Promise<string> => {
    if (!this.bundled) throw new Error('没有内置清单')
    return readFile(this.bundled, 'utf8')
  }

  /** 包内地址就地读（蜂窝上没有网络也要能出频道表），其余照常走网络。 */
  private async readText(url: string): Promise<string> {
    const asset = bundledLiveAsset(url)
    if (!asset) return fetchText(url)
    if (!this.bundled) throw new Error('没有内置直播清单')
    return readFile(join(dirname(this.bundled), asset), 'utf8')
  }

  async refresh(): Promise<LiveSourceView[]> {
    await this.load()
    const seeded = await seedLiveSources(this.state, url => this.readText(url), () => randomUUID(), this.readBundled)
    if (seeded.changed || seeded.state.seededVersion !== this.state.seededVersion) {
      await this.commit(seeded.state)
      this.cache.forget()
    }
    // A source whose channel count was recorded by an older seed may now be empty; the first
    // catalogue read repairs it, so refreshing counts here would only add latency.
    return liveSourceViews(this.state)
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
    return liveCatalogueOf(source, channels, this.image)
  }

  async stream(channelId: string, line?: number, sourceId?: string): Promise<LiveStream> {
    await this.load()
    const source = this.activeSource(sourceId)
    const channels = await this.cache.channels(source)
    const channel = channels.find(entry => entry.id === channelId)
    if (!channel) throw new Error('频道已不在该直播源中')
    const { url, line: chosen } = liveStreamOf(channel, line)
    return { url: this.relay(url), format: liveFormatOf(url), ...(chosen.label ? { label: chosen.label } : {}) }
  }
}

async function fetchText(url: string): Promise<string> {
  const { text } = await getText(url, { timeoutMs: 15_000, headers: { Accept: '*/*', 'User-Agent': 'Lavf/60.0' } }, 8 * 1024 * 1024)
  return text
}
