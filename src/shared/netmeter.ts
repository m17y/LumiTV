// 播放器右下角那个小读数：此刻这条线路多快、响应多久。
// 只取头部一小段——够判断快慢，又不至于为了读个数字把整集拖一遍。

/** 一次取样最多要多少字节 */
export const NET_SAMPLE_BYTES = 32 * 1024
/** 少于这么多字节，算出来的速度是计时抖动而不是带宽 */
export const NET_SPEED_MIN_BYTES = 16 * 1024
/** 少于这么多毫秒，除法就是在拿计时器误差当结果 */
export const NET_SPEED_MIN_MS = 15
/** 播放列表（尤其是多码率的）要往里走几层才碰得到媒体分片 */
export const NET_PLAYLIST_HOPS = 3
/** 这么大的响应才留正文，用来认出播放列表 */
export const NET_TEXT_LIMIT = 8 * 1024
/** 取样超时 */
export const NET_PROBE_TIMEOUT_MS = 6000

export interface NetSample {
  /** 首字节时间（毫秒）：这条线路此刻响应多快 */
  rttMs: number
  /** 这轮真正收到的字节数 */
  bytes: number
  /** 请求总耗时（毫秒） */
  ms: number
  /** 下载速度（字节/秒）；样本太小或太短时不填，宁可空着也不报一个假数 */
  bytesPerSecond?: number
  /** 上面那个数只是下限（计时精度不够了）：快到这个程度以上，读数就是「≥ X」 */
  speedFloor?: boolean
}

export interface NetProbeOptions {
  /** 取样上限（字节），超过上限会被夹回去 */
  bytes?: number
  timeoutMs?: number
}

export interface NetResponse {
  status: number
  /** 到首字节的时间（毫秒） */
  rttMs: number
  /** 整个响应读完的时间（毫秒） */
  ms: number
  bytes: number
  /** 小响应的正文：靠它认出播放列表，再往里走到真正的分片 */
  text?: string
}

/** 运行时自己的取数方式：桌面走主进程，手机走本机代理。 */
export type NetFetch = (url: string, range: string, signal: AbortSignal | undefined) => Promise<NetResponse>

const clampBytes = (value: number | undefined): number => {
  const wanted = value === undefined ? NET_SAMPLE_BYTES : Math.trunc(value)
  return Math.min(Math.max(1, Number.isFinite(wanted) ? wanted : NET_SAMPLE_BYTES), 512 * 1024)
}

/** 超时和调用方的取消都汇到一个信号上：AbortSignal.any 在 iOS 15 上还没有。 */
function withDeadline(signal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const forward = () => controller.abort()
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener('abort', forward, { once: true })
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', forward)
    },
  }
}

/** 播放列表里第一条真正的地址：跳过注释和空行，相对路径按列表自己的地址展开。 */
export function nextPlaylistEntry(text: string, base: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const entry = line.trim()
    if (!entry || entry.startsWith('#')) continue
    try {
      const resolved = new URL(entry, base)
      return resolved.protocol === 'http:' || resolved.protocol === 'https:' ? resolved.href : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * 量一次这条线路：延迟取首字节时间，速度取这轮真正下到的字节。
 * 目标是播放列表时继续往里走一层——列表本身太小，拿它算速度等于在量服务器打字的速度。
 */
export async function sampleNetwork(url: string, fetch: NetFetch, options: NetProbeOptions = {}): Promise<NetSample> {
  const limit = clampBytes(options.bytes)
  const range = `bytes=0-${limit - 1}`
  const deadline = withDeadline(undefined, options.timeoutMs ?? NET_PROBE_TIMEOUT_MS)
  let target = url
  let largest: NetResponse | undefined
  let rttMs = 0
  try {
    for (let hop = 0; hop < NET_PLAYLIST_HOPS; hop += 1) {
      const answer = await fetch(target, range, deadline.signal)
      if (!largest || answer.bytes > largest.bytes) largest = answer
      // 第一跳就是对这条线路的延迟取样；后面几跳是同一个 CDN，不再重复计延迟。
      if (!rttMs) rttMs = answer.rttMs
      const next = answer.text?.trimStart().startsWith('#EXTM3U') ? nextPlaylistEntry(answer.text, target) : undefined
      if (!next || next === target) break
      target = next
    }
  } finally {
    deadline.dispose()
  }
  if (!largest) throw new Error('NET_PROBE_FAILED')
  const body = Math.max(0, largest.ms - largest.rttMs)
  // 小样本算出来的是计时器抖动，不如不报；快到自己量不准的程度，就报个下限。
  const floored = body < NET_SPEED_MIN_MS
  const bytesPerSecond = largest.bytes >= NET_SPEED_MIN_BYTES
    ? Math.round((largest.bytes * 1000) / (floored ? Math.max(body, 1) : body))
    : undefined
  return {
    rttMs: Math.max(0, Math.round(rttMs)),
    bytes: largest.bytes,
    ms: Math.max(0, Math.round(largest.ms)),
    ...(bytesPerSecond === undefined ? {} : { bytesPerSecond, ...(floored ? { speedFloor: true } : {}) }),
  }
}
