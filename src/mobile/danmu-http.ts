import { proxyFetch } from './native-bridge'

export interface DanmuHttpOptions {
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  maxBytes?: number
  signal?: AbortSignal
  followRedirects?: boolean
  rawBinary?: boolean
  decompressBrotli?: boolean
}

export interface DanmuHttpResponse {
  status: number
  headers: Record<string, string>
  body: Uint8Array
  text: string
}

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

export function buildQueryString(params: Record<string, string | number | boolean | undefined | null>): string {
  return Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join('&')
}

export async function danmuRequest(rawUrl: string, options: DanmuHttpOptions = {}): Promise<DanmuHttpResponse> {
  if (options.signal?.aborted) throw new Error('DANMU_ABORTED')
  const res = await proxyFetch(rawUrl, {
    method: options.method ?? 'GET',
    headers: {
      'User-Agent': DEFAULT_UA,
      Accept: 'application/json, text/plain, */*',
      ...options.headers,
    },
    body: options.body,
    timeoutMs: options.timeoutMs ?? 7000,
    followRedirects: options.followRedirects !== false,
    binary: Boolean(options.rawBinary || options.decompressBrotli),
    decompress: options.decompressBrotli ? 'br' : options.rawBinary ? 'none' : 'auto',
    signal: options.signal,
  })
  return {
    status: res.status,
    headers: res.headers,
    body: res.bytes,
    text: res.text,
  }
}

export async function danmuGetJson<T = unknown>(
  url: string,
  options: Omit<DanmuHttpOptions, 'method' | 'body' | 'rawBinary'> = {},
): Promise<{ status: number; headers: Record<string, string>; data: T | null }> {
  const res = await danmuRequest(url, { ...options, method: 'GET' })
  if (res.status < 200 || res.status >= 300 || !res.text) return { status: res.status, headers: res.headers, data: null }
  try {
    return { status: res.status, headers: res.headers, data: JSON.parse(res.text) as T }
  } catch {
    return { status: res.status, headers: res.headers, data: null }
  }
}

export async function danmuPostJson<T = unknown>(
  url: string,
  body: string,
  options: Omit<DanmuHttpOptions, 'method' | 'body' | 'rawBinary'> = {},
): Promise<{ status: number; headers: Record<string, string>; data: T | null }> {
  const res = await danmuRequest(url, { ...options, method: 'POST', body })
  if (res.status < 200 || res.status >= 300 || !res.text) return { status: res.status, headers: res.headers, data: null }
  try {
    return { status: res.status, headers: res.headers, data: JSON.parse(res.text) as T }
  } catch {
    return { status: res.status, headers: res.headers, data: null }
  }
}

export async function runPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (!items.length) return []
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runWorker = async () => {
    while (nextIndex < items.length) {
      if (signal?.aborted) return
      const current = nextIndex++
      results[current] = await worker(items[current]!, current)
    }
  }
  await Promise.all(Array.from({ length: limit }, runWorker))
  return results
}
