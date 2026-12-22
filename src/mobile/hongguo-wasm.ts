/**
 * 红果实验在手机 WebView 里的 SDK 宿主。
 *
 * 桌面跑的是 src/main/hongguo/openhongguo.js（Node 绑定）；浏览器里没有 node:fs /
 * node:https，这里只保留它最小的那层：装载同一份 Go wasm，用壳的代理做 transport，
 * 设备档案存到壳的应用存储。接口与桌面完全一致（listEpisodes / resolvePlayback）。
 */

import '../main/hongguo/wasm-exec.js'
import type { Episode, Page, PlaybackResult } from '../main/hongguo/openhongguo'
import { proxyFetch, storageRead, storageWrite } from './native-bridge'
import { createHongguoTransport, type HongguoTransport } from './hongguo-transport'

type Call = (name: string, args: string) => Promise<string>

interface GoRuntime {
  newClient(options: {
    transport: HongguoTransport
    profile: HongguoProfileStore
    log?: (line: string) => void
    options: string
  }): { call?: Call; error?: { code?: string; message?: string } }
}

interface GoConstructor {
  new (): { importObject: WebAssembly.Imports; run(instance: WebAssembly.Instance): Promise<void> }
}

export class HongguoError extends Error {
  readonly code: string

  constructor(message: string, code = 'UNKNOWN') {
    super(message)
    this.name = 'HongguoError'
    this.code = code
  }
}

function toHongguoError(raw: unknown): Error {
  if (raw instanceof Error) return raw
  const data = typeof raw === 'object' && raw !== null ? raw as { code?: unknown; message?: unknown } : {}
  const message = typeof data.message === 'string' && data.message ? data.message : '红果接口出错了'
  return new HongguoError(message, typeof data.code === 'string' ? data.code : 'UNKNOWN')
}

let loading: Promise<GoRuntime> | undefined

async function loadRuntime(): Promise<GoRuntime> {
  loading ??= (async () => {
    const Go = (globalThis as { Go?: GoConstructor }).Go
    if (!Go) throw new HongguoError('红果实验的引擎没有加载')
    const response = await fetch(new URL('hongguo.wasm', document.baseURI).href)
    if (!response.ok) throw new HongguoError('红果实验的引擎下载失败')
    const bytes = await response.arrayBuffer()
    const go = new Go()
    const { instance } = await WebAssembly.instantiate(bytes, go.importObject)
    void go.run(instance).catch(error => console.error('hongguo wasm stopped', error))
    let runtime: GoRuntime | undefined
    for (let attempt = 0; attempt < 50 && !runtime; attempt += 1) {
      runtime = (globalThis as { __openhongguo?: GoRuntime }).__openhongguo
      if (!runtime) await new Promise(resolve => setTimeout(resolve, 20))
    }
    if (!runtime) throw new HongguoError('红果实验的引擎没有启动')
    return runtime
  })().catch(error => { loading = undefined; throw error })
  return loading
}

/** 设备档案：存在壳的应用私有存储里，换设备或清数据后重新匿名注册。 */
export interface HongguoProfileStore {
  load(): Promise<string | null>
  save(json: string): Promise<void>
  reset(): Promise<void>
}

export function mobileProfileStore(key = 'hongguo-device'): HongguoProfileStore {
  let cleared = false
  return {
    load: async () => {
      if (cleared) return null
      try {
        const value = await storageRead(key)
        return value && value.length ? value : null
      } catch { return null }
    },
    save: async json => { cleared = false; await storageWrite(key, json) },
    reset: async () => { cleared = true; await storageWrite(key, '').catch(() => {}) },
  }
}

export interface MobileHongguoClient {
  listEpisodes(seriesId: string, options?: { cursor?: string }): Promise<Page<Episode>>
  resolvePlayback(episodeId: string): Promise<PlaybackResult>
}

export async function createMobileHongguoClient(options: { transport?: HongguoTransport } = {}): Promise<MobileHongguoClient> {
  const runtime = await loadRuntime()
  const created = runtime.newClient({
    transport: options.transport ?? createHongguoTransport(proxyFetch),
    profile: mobileProfileStore(),
    log: line => console.info('[hongguo]', line),
    options: JSON.stringify({ retryAttempts: 2, deviceResets: 2 }),
  })
  const call = created.call
  if (!call) throw new HongguoError(created.error?.message || '红果实验的引擎没有启动', created.error?.code)
  const invoke = async <T>(name: string, ...args: unknown[]): Promise<T> => {
    let out: string
    try {
      out = await call(name, JSON.stringify(args))
    } catch (error) {
      throw toHongguoError(error)
    }
    if (out === undefined || out === 'null') return undefined as T
    return JSON.parse(out) as T
  }
  return {
    listEpisodes: (seriesId, listOptions) => invoke<Page<Episode>>('listEpisodes', seriesId, listOptions ?? {}),
    resolvePlayback: episodeId => invoke<PlaybackResult>('resolvePlayback', episodeId),
  }
}
