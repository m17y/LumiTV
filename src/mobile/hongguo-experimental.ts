/**
 * 手机上的红果实验：走红果 App 的签名接口拿全集分集、取流、在 WebView 里用 WebCrypto
 * 解密，再把解好的 MP4 分块交回壳，换成一个带 Range 的 127.0.0.1 地址给 <video>。
 *
 * 墙里没有 node，所以这里和桌面 src/main/data/hongguo-experimental.ts 是同一套逻辑的
 * 浏览器实现：同一份 wasm SDK、同一份 pickHongguoStream、同一份 decryptCencMp4。
 */

import type { Quality } from '../contract/types'
import { extra } from '../copy.extra'
import type { HongguoEpisode, HongguoPlayback } from '../shared/hongguo'
import { pickHongguoStream } from '../shared/hongguo'
import { decryptCencMp4 } from '../main/hongguo/cenc'
import { getNativeConfigSync, proxyFetch, storageRead, storageWrite } from './native-bridge'
import { createMobileHongguoClient, type MobileHongguoClient } from './hongguo-wasm'

const LIST_TTL = 10 * 60 * 1000
const MAX_DOWNLOAD_BYTES = 400 * 1024 * 1024
// 两个壳的本地请求体上限都是 8MB；留出 JSON 余量，一块 4MB。
const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024

export interface MobileHongguoExperimentalOptions {
  quality: () => Promise<Quality>
  enabled?: () => Promise<boolean>
  createClient?: () => Promise<MobileHongguoClient>
}

async function cacheKey(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

export class MobileHongguoExperimental {
  private clientPromise?: Promise<MobileHongguoClient>
  private readonly episodeLists = new Map<string, { at: number; value: HongguoEpisode[] }>()
  private readonly inflight = new Map<string, Promise<HongguoPlayback>>()

  constructor(private readonly options: MobileHongguoExperimentalOptions) {}

  private async assertEnabled(): Promise<void> {
    if (this.options.enabled && !(await this.options.enabled())) throw new Error(extra.hongguoExperimentalOff)
  }

  private client(): Promise<MobileHongguoClient> {
    this.clientPromise ??= (this.options.createClient ?? (() => createMobileHongguoClient()))()
      .catch(error => { this.clientPromise = undefined; throw error })
    return this.clientPromise
  }

  /** 全部分集（签名接口）；按集号排序去重。 */
  async episodes(seriesId: string): Promise<HongguoEpisode[]> {
    await this.assertEnabled()
    if (!/^\d{6,}$/.test(seriesId)) throw new Error('INVALID_INPUT')
    const cached = this.episodeLists.get(seriesId)
    if (cached && Date.now() - cached.at < LIST_TTL) return cached.value
    const client = await this.client()
    const items: HongguoEpisode[] = []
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
      .map(episode => ({
        number: episode.number,
        id: episode.id,
        ...(episode.title ? { title: episode.title } : {}),
        playable: episode.playable !== false,
      }))
    this.episodeLists.set(seriesId, { at: Date.now(), value })
    return value
  }

  /** 取一集的流、解密、交给壳存起来，返回本机可播地址。同一集同时点两次只下一次。 */
  async play(seriesId: string, episode: number): Promise<HongguoPlayback> {
    await this.assertEnabled()
    if (!Number.isInteger(episode) || episode < 1) throw new Error('INVALID_INPUT')
    const list = await this.episodes(seriesId)
    const target = list.find(entry => entry.number === episode)
    if (!target) throw new Error(extra.hongguoEpisodeMissing)
    if (!target.playable) throw new Error(extra.hongguoEpisodeBlocked)
    const quality = await this.options.quality()
    const key = target.id + ':' + quality
    const running = this.inflight.get(key)
    if (running) return running
    const task = this.load(target, quality, key).finally(() => { this.inflight.delete(key) })
    this.inflight.set(key, task)
    return task
  }

  private async load(episode: HongguoEpisode, quality: Quality, key: string): Promise<HongguoPlayback> {
    const hash = await cacheKey(key)
    const url = this.fileUrl(hash)
    const meta = await this.readMeta(hash)
    if (url && await this.exists(url)) return { url, duration: meta.duration ?? 0, definition: meta.definition ?? '' }

    const client = await this.client()
    const result = await client.resolvePlayback(episode.id)
    const stream = pickHongguoStream(result.playback.streams ?? [], quality)
    if (!stream?.url) throw new Error(extra.hongguoPlaybackUnavailable)
    if (result.playback.protected && !result.contentKey?.key) throw new Error(extra.hongguoPlaybackUnavailable)
    const file = await proxyFetch(stream.url, {
      timeoutMs: 45_000,
      followRedirects: true,
      binary: true,
      decompress: 'none',
    })
    if (file.status !== 200) throw new Error(extra.hongguoPlaybackUnavailable)
    if (file.bytes.byteLength > MAX_DOWNLOAD_BYTES) throw new Error(extra.hongguoPlaybackUnavailable)
    const plain = result.playback.protected ? await decryptCencMp4(file.bytes, result.contentKey!.key) : file.bytes

    const playable = await this.store(hash, plain)
    const value = {
      duration: result.playback.duration_seconds ?? 0,
      definition: stream.definition ?? '',
    }
    await storageWrite('hg-meta-' + hash, JSON.stringify(value)).catch(() => {})
    return { url: playable, duration: value.duration, definition: value.definition }
  }

  private fileUrl(hash: string): string | undefined {
    const cfg = getNativeConfigSync()
    return cfg.token ? `${cfg.origin}/__lumi/hongguo/${cfg.token}/${hash}.mp4` : undefined
  }

  private async exists(url: string): Promise<boolean> {
    try {
      const res = await fetch(url, { method: 'HEAD', cache: 'no-store' })
      return res.ok
    } catch { return false }
  }

  private async readMeta(hash: string): Promise<{ duration?: number; definition?: string }> {
    try {
      const value = await storageRead('hg-meta-' + hash)
      return value ? JSON.parse(value) as { duration?: number; definition?: string } : {}
    } catch { return {} }
  }

  /** 把解好的 MP4 分块传进壳里，返回本机可播地址。没有壳时（浏览器预览）退回 blob。 */
  private async store(hash: string, bytes: Uint8Array): Promise<string> {
    const cfg = getNativeConfigSync()
    if (!cfg.token) return URL.createObjectURL(new Blob([bytes.slice()], { type: 'video/mp4' }))
    for (let offset = 0; offset < bytes.byteLength; offset += UPLOAD_CHUNK_BYTES) {
      const chunk = bytes.subarray(offset, Math.min(offset + UPLOAD_CHUNK_BYTES, bytes.byteLength))
      const res = await fetch(
        `${cfg.origin}/__lumi/hongguo/upload/${hash}?offset=${offset}&total=${bytes.byteLength}`,
        {
          method: 'POST',
          headers: { 'X-Lumi-Token': cfg.token, 'Content-Type': 'application/octet-stream' },
          body: chunk.slice(),
          cache: 'no-store',
        },
      )
      if (!res.ok) throw new Error(extra.hongguoPlaybackFailed)
    }
    return `${cfg.origin}/__lumi/hongguo/${cfg.token}/${hash}.mp4`
  }
}
