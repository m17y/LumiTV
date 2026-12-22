/**
 * 红果实验的签名接口走手机壳的字节代理（proxyFetch）。
 *
 * 浏览器里没有 node:http，桌面那份 nodeTransport 用不了；这里按同一个契约
 * 把请求转给壳：请求体是二进制，所以走 base64；响应原样交回给 wasm 里的 SDK
 * （它自己按 Content-Encoding 解压，所以 decompress 传 none）。
 */

export interface HongguoTransportRequest {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: Uint8Array
}

export interface HongguoTransportResponse {
  status: number
  headers: Record<string, string>
  cookies: Record<string, string>
  body: Uint8Array
}

export type HongguoTransport = (request: HongguoTransportRequest) => Promise<HongguoTransportResponse>

const COOKIE_ATTRIBUTES = new Set([
  'path', 'domain', 'expires', 'max-age', 'samesite', 'priority', 'partitioned',
  'version', 'comment', 'secure', 'httponly', 'port', 'discard',
])

/**
 * 壳把多条 Set-Cookie 拼成一个头返回（Android 用 "; "，iOS 的 allHeaderFields 用 ", "）。
 * 这里把它拆回 name → value。
 *
 * 逗号只可能是 Expires 里的日期逗号（后面不是 name=），或者是 iOS 把下一条 cookie
 * 接过来的分隔符。用「逗号后面紧跟 name=」来区分，日期里的逗号不会被误切。
 */
export function parseSetCookies(header: string | undefined): Record<string, string> {
  if (!header) return {}
  const flattened = header.replace(/,\s*(?=[^=;,\s]+=)/g, '; ')
  const cookies: Record<string, string> = {}
  for (const part of flattened.split(';')) {
    const segment = part.trim()
    const at = segment.indexOf('=')
    if (at <= 0) continue
    const name = segment.slice(0, at).trim()
    const value = segment.slice(at + 1).trim()
    if (!name || COOKIE_ATTRIBUTES.has(name.toLowerCase())) continue
    cookies[name] = value
  }
  return cookies
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let at = 0; at < bytes.length; at += chunk) {
    binary += String.fromCharCode(...bytes.subarray(at, at + chunk))
  }
  return btoa(binary)
}

export function createHongguoTransport(fetchProxy: typeof import('./native-bridge').proxyFetch): HongguoTransport {
  return async request => {
    const body = request.body && request.body.byteLength > 0 ? { bodyBase64: bytesToBase64(request.body) } : {}
    const result = await fetchProxy(request.url, {
      method: request.method === 'POST' ? 'POST' : 'GET',
      headers: request.headers ?? {},
      ...body,
      timeoutMs: 30_000,
      followRedirects: true,
      binary: true,
      decompress: 'none',
    })
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(result.headers)) {
      if (name.toLowerCase() === 'set-cookie') continue
      headers[name.toLowerCase()] = String(value)
    }
    return {
      status: result.status,
      headers,
      cookies: parseSetCookies(result.headers['set-cookie']),
      body: result.bytes,
    }
  }
}
