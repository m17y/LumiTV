import { NET_PROBE_TIMEOUT_MS, NET_TEXT_LIMIT, sampleNetwork, type NetProbeOptions, type NetResponse, type NetSample } from '../shared/netmeter'
import { proxyFetch } from './native-bridge'

const USER_AGENT = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
const utf8 = new TextDecoder()

/**
 * 手机上的播放地址都换成了本机代理地址，真正要量的是它背后那条线路。
 * 代理把原地址塞在 u= 里（base64url）；没有 u 的就是注册过的播放列表，只能问播放服务。
 */
export function upstreamTarget(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return undefined
    const encoded = parsed.searchParams.get('u')
    if (!encoded) return undefined
    const binary = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'))
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0))
    const raw = utf8.decode(bytes)
    return /^https?:\/\//i.test(raw) ? raw : undefined
  } catch {
    return undefined
  }
}

// 原生播放（iOS）拿到的是注册过的列表地址，原地址不在里面：播放服务在发布时记一笔。
const published = new Map<string, string>()

export function rememberNetTarget(local: string, upstream: string | undefined) {
  if (!upstream || !/^https?:\/\//i.test(upstream)) return
  published.set(local, upstream)
  if (published.size > 64) published.delete(published.keys().next().value as string)
}

/** 这个播放地址真正该量的是哪条线路：量回环等于量本机自己。 */
export function netTarget(url: string): string {
  return upstreamTarget(url) ?? published.get(url) ?? url
}

/**
 * 取样走本机代理。代理是「整个响应读完才回来」，所以拿不到真正的首字节时间，只取总耗时；
 * 调用方因此只在要小样（1 字节）时把它当延迟用。
 */
async function probe(url: string, range: string, signal?: AbortSignal): Promise<NetResponse> {
  const started = performance.now()
  const res = await proxyFetch(url, {
    headers: { Range: range, 'Accept-Encoding': 'identity', 'User-Agent': USER_AGENT },
    timeoutMs: NET_PROBE_TIMEOUT_MS,
    decompress: 'none',
    binary: true,
    signal,
  })
  const ms = performance.now() - started
  const bytes = res.bytes.byteLength
  return {
    status: res.status,
    rttMs: ms,
    ms,
    bytes,
    ...(bytes > 0 && bytes <= NET_TEXT_LIMIT ? { text: utf8.decode(res.bytes) } : {}),
  }
}

export async function probeMobile(url: string, options: NetProbeOptions = {}): Promise<NetSample | null> {
  try {
    return await sampleNetwork(netTarget(url), probe, options)
  } catch {
    return null
  }
}
