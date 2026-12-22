import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Quality } from '../../contract/types'
import type { HongguoEpisode, HongguoPlayback } from '../../shared/hongguo'
import { extra } from '../../copy.extra'
import { openPublic, readLimited } from '../playback/network'
import { decryptCencMp4 } from '../hongguo/cenc'
import { createClient, type Client, type Episode, type Stream } from '../hongguo/openhongguo'

/** 设置里的清晰度（1080P）对应的流高度（1080）。4K 只有 1080p 及以下可用，就取最高的。 */
const TARGET_HEIGHT: Record<Quality, number> = { '4K': 2160, '1080P': 1080, '720P': 720, '480P': 480 }

const MAX_DOWNLOAD_BYTES = 400 * 1024 * 1024
const CACHE_MAX_BYTES = 1.5 * 1024 * 1024 * 1024
const CACHE_MAX_AGE_MS = 7 * 24 * 3600 * 1000

/** 从一组流里挑一档：先找不超过目标高度里最高的一档，没有就取最低的。只要普通 MP4。 */
export function pickStream(streams: Stream[], quality: Quality): Stream | undefined {
  const heightOf = (stream: Stream) => stream.height ?? Number((stream.definition ?? '').replace(/p$/i, '')) ?? 0
  const candidates = streams.filter(stream => Boolean(stream.url) && !stream.hls && !stream.dash)
  if (!candidates.length) return undefined
  const sorted = [...candidates].sort((a, b) => heightOf(a) - heightOf(b))
  const target = TARGET_HEIGHT[quality] ?? 1080
  const under = sorted.filter(stream => heightOf(stream) <= target)
  return under[under.length - 1] ?? sorted[0]
}

export interface HongguoExperimentalOptions {
  /** userData 下的专用目录：匿名设备档案和已经解好的缓存都放这里。 */
  dir: string
  /** 只有设置里的实验开关打开时才走红果 App 接口。 */
  enabled: () => boolean
  quality: () => Quality
  registerFile: (path: string) => string
}

/**
 * 红果短剧的桌面实验功能：走 openhongguo 的签名接口拿全集，
 * 用 SDK 给的 contentKey 在本地解开 CENC（cenc-aes-ctr）MP4，再交给本机媒体服务。
 *
 * 这是实验功能，不是默认内容源：接口靠逆向签名，红果随时可能改。
 * 开关只做在桌面端的设置里，手机 / TV 不接。
 */
export class HongguoExperimental {
  private clientPromise?: Promise<Client>
  private readonly episodeLists = new Map<string, { at: number; value: HongguoEpisode[] }>()
  private readonly inflight = new Map<string, Promise<HongguoPlayback>>()
  private pruned = false

  constructor(private readonly options: HongguoExperimentalOptions) {}

  private assertEnabled(): void {
    if (!this.options.enabled()) throw new Error(extra.hongguoExperimentalOff)
  }

  private client(): Promise<Client> {
    this.clientPromise ??= createClient({
      profile: join(this.options.dir, 'device.json'),
      retryAttempts: 2,
      deviceResets: 2,
      log: line => console.info('[hongguo]', line),
    }).catch(error => { this.clientPromise = undefined; throw error })
    return this.clientPromise
  }

  private async prune(): Promise<void> {
    if (this.pruned) return
    this.pruned = true
    try {
      const dir = join(this.options.dir, 'cache')
      const files = await readdir(dir)
      let total = 0
      const entries: { path: string; size: number; at: number }[] = []
      for (const name of files) {
        if (!name.endsWith('.mp4')) continue
        const path = join(dir, name)
        try {
          const info = await stat(path)
          if (Date.now() - info.mtimeMs > CACHE_MAX_AGE_MS) { await unlink(path).catch(() => {}); continue }
          entries.push({ path, size: info.size, at: info.mtimeMs })
        } catch { /* 读完就被删了也无所谓 */ }
      }
      entries.sort((a, b) => b.at - a.at)
      for (const entry of entries) {
        total += entry.size
        if (total > CACHE_MAX_BYTES) await unlink(entry.path).catch(() => {})
      }
    } catch { /* 没有缓存目录就是第一回合 */ }
  }

  /** 全部分集（签名接口）；按集号排序去重。 */
  async episodes(seriesId: string): Promise<HongguoEpisode[]> {
    this.assertEnabled()
    if (!/^\d{6,}$/.test(seriesId)) throw new Error('INVALID_INPUT')
    const cached = this.episodeLists.get(seriesId)
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.value
    const client = await this.client()
    const items: Episode[] = []
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < 30; page += 1) {
      const result = await client.listEpisodes(seriesId, cursor ? { cursor } : {})
      items.push(...result.items)
      // 游标不前进就停：服务端抽风时不能在这里转 30 圈。
      if (!result.has_more || !result.cursor || seenCursors.has(result.cursor)) break
      seenCursors.add(result.cursor)
      cursor = result.cursor
    }
    if (!items.length) throw new Error(extra.hongguoExperimentalEmpty)
    const seen = new Set<number>()
    const value = items
      .filter(episode => Number.isInteger(episode.number) && !seen.has(episode.number) && seen.add(episode.number))
      .sort((a, b) => a.number - b.number)
      .map(episode => ({ number: episode.number, id: episode.id, ...(episode.title ? { title: episode.title } : {}), playable: episode.playable !== false }))
    this.episodeLists.set(seriesId, { at: Date.now(), value })
    return value
  }

  /** 取一集的流地址、解密、落盘，返回本地可播地址。同一集同时点两次只下一次。 */
  async play(seriesId: string, episode: number): Promise<HongguoPlayback> {
    this.assertEnabled()
    if (!Number.isInteger(episode) || episode < 1) throw new Error('INVALID_INPUT')
    const list = await this.episodes(seriesId)
    const target = list.find(entry => entry.number === episode)
    if (!target) throw new Error(extra.hongguoEpisodeMissing)
    if (!target.playable) throw new Error(extra.hongguoEpisodeBlocked)
    const quality = this.options.quality()
    const key = target.id + ':' + quality
    const running = this.inflight.get(key)
    if (running) return running
    const task = this.load(target, quality, key).finally(() => { this.inflight.delete(key) })
    this.inflight.set(key, task)
    return task
  }

  private async load(episode: HongguoEpisode, quality: Quality, key: string): Promise<HongguoPlayback> {
    await this.prune()
    const dir = join(this.options.dir, 'cache')
    const tag = createHash('sha1').update(key).digest('hex')
    const file = join(dir, tag + '.mp4')
    const metaFile = join(dir, tag + '.json')
    try {
      await stat(file)
      const meta: { duration?: number; definition?: string } = await readFile(metaFile, 'utf8')
        .then(text => JSON.parse(text) as { duration?: number; definition?: string })
        .catch(() => ({}))
      return { url: this.options.registerFile(file), duration: meta.duration ?? 0, definition: meta.definition ?? '' }
    } catch { /* 还得去取 */ }

    const client = await this.client()
    const result = await client.resolvePlayback(episode.id)
    const stream = pickStream(result.playback.streams ?? [], quality)
    if (!stream?.url) throw new Error(extra.hongguoPlaybackUnavailable)
    if (result.playback.protected && !result.contentKey?.key) throw new Error(extra.hongguoPlaybackUnavailable)

    const { response } = await openPublic(stream.url, { timeoutMs: 30000 })
    if (response.statusCode !== 200) { response.resume(); throw new Error(extra.hongguoPlaybackUnavailable) }
    const encrypted = await readLimited(response, MAX_DOWNLOAD_BYTES)
    const plain = result.playback.protected ? decryptCencMp4(encrypted, result.contentKey!.key) : encrypted

    await mkdir(dir, { recursive: true })
    const tmp = file + '.' + process.pid + '.tmp'
    await writeFile(tmp, plain)
    await rename(tmp, file)
    const meta = { duration: result.playback.duration_seconds ?? 0, definition: stream.definition ?? '' }
    await writeFile(metaFile, JSON.stringify(meta)).catch(() => {})
    return { url: this.options.registerFile(file), duration: meta.duration, definition: meta.definition }
  }
}
