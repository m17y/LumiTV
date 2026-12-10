import http, { type IncomingMessage } from 'node:http'
import https from 'node:https'
import { validatePublicUrl } from '../playback/network'
import { decompressBrotli, decompressByEncoding } from './codec'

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

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

export function buildQueryString(params: Record<string, string | number | boolean | undefined | null>): string {
  return Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join('&')
}

export async function danmuRequest(
  rawUrl: string,
  options: DanmuHttpOptions = {},
  depth = 0,
): Promise<DanmuHttpResponse> {
  if (options.signal?.aborted) throw new Error('DANMU_ABORTED')
  const url = validatePublicUrl(rawUrl)
  if (depth > 4) throw new Error('Too many redirects')

  const method = options.method ?? 'GET'
  const timeoutMs = options.timeoutMs ?? 7000
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024
  const bodyBuf = options.body !== undefined ? Buffer.from(options.body, 'utf8') : undefined

  const headers: Record<string, string> = {
    'User-Agent': DEFAULT_UA,
    'Accept': 'application/json, text/plain, */*',
    'Accept-Encoding': options.rawBinary ? 'identity' : 'gzip, deflate, br',
    ...options.headers,
  }
  if (bodyBuf && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
    headers['Content-Length'] = String(bodyBuf.length)
  }

  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      method,
      headers,
      signal: options.signal,
    }, resolve)
    req.setTimeout(timeoutMs, () => req.destroy(new Error('DANMU_TIMEOUT')))
    req.once('error', reject)
    if (bodyBuf) req.write(bodyBuf)
    req.end()
  })

  const status = res.statusCode ?? 0
  if (options.followRedirects !== false && [301, 302, 303, 307, 308].includes(status) && res.headers.location) {
    res.destroy()
    return danmuRequest(new URL(res.headers.location, url).toString(), options, depth + 1)
  }

  const normalizedHeaders: Record<string, string> = {}
  for (const [key, val] of Object.entries(res.headers)) {
    if (val === undefined) continue
    normalizedHeaders[key.toLowerCase()] = Array.isArray(val) ? val.join('; ') : val
  }

  const chunks: Buffer[] = []
  let total = 0
  try {
    for await (const chunk of res) {
      if (options.signal?.aborted) { res.destroy(); throw new Error('DANMU_ABORTED') }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) { res.destroy(); throw new Error('DANMU_RESPONSE_TOO_LARGE') }
      chunks.push(buf)
    }
  } finally {
    if (!res.destroyed) res.destroy()
  }

  const rawBody = Buffer.concat(chunks)
  const body = options.decompressBrotli
    ? decompressBrotli(rawBody)
    : options.rawBinary
      ? rawBody
      : decompressByEncoding(rawBody, normalizedHeaders['content-encoding'])
  const text = options.rawBinary || options.decompressBrotli ? '' : body.toString('utf8').replace(/^\uFEFF/, '')
  return { status, headers: normalizedHeaders, body, text }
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

/**
 * Runs async tasks with bounded concurrency and cooperative AbortSignal cancellation.
 */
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
