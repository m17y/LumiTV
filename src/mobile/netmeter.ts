import { NET_PROBE_TIMEOUT_MS, NET_TEXT_LIMIT, sampleNetwork, type NetProbeOptions, type NetResponse, type NetSample } from '../shared/netmeter'
import { proxyFetch } from './native-bridge'

const USER_AGENT = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
const decoder = new TextDecoder()

/**
 * 手机端没有主进程，取样走本机代理：回环上多出来的那点耗时是毫秒级，
 * 但代理是「整个响应读完才回来」，所以拿不到真正的首字节时间——只取总耗时。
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
    ...(bytes > 0 && bytes <= NET_TEXT_LIMIT ? { text: decoder.decode(res.bytes) } : {}),
  }
}

export async function probeMobile(url: string, options: NetProbeOptions = {}): Promise<NetSample | null> {
  try {
    return await sampleNetwork(url, probe, options)
  } catch {
    return null
  }
}
