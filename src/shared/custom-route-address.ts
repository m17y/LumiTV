import { extra } from '../copy.extra'

const LOCAL_SUFFIX = /(?:^|\.)(?:localhost|local|internal|home|lan|test|invalid|onion)$/i

/**
 * Origins the user entered themselves as a line. A self-hosted backend (a NAS, this machine) is
 * reached by a private address, so those origins alone may resolve onto the local network; every
 * address a line's content merely mentions stays public. Cleared by nothing: the set only grows
 * while the process lives, and each entry is an origin the user typed.
 */
const permittedLanOrigins = new Set<string>()

export function permitLanOrigin(origin: string): void {
  try { permittedLanOrigins.add(new URL(origin).origin) } catch { /* An unusable origin simply stays public. */ }
}

export const isPermittedLanOrigin = (url: URL): boolean => permittedLanOrigins.has(url.origin)

/** A private or single-label address: what a line may use only when the user chose it. */
export function isLocalHostName(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
  if (LOCAL_SUFFIX.test(name)) return true
  if (/^\d+\.\d+\.\d+\.\d+$/.test(name)) {
    const [a = 0, b = 0] = name.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19))
  }
  return name === '::1' || /^f[cd]/.test(name) || /^fe[89ab]/.test(name) || name === '::'
}

/** Browsers block these service ports under the Fetch standard. Media CDNs can use ports like 65 and 18443. */
const BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179,
  389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601,
  636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])
export const allowedPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535 && !BAD_PORTS.has(port)

export function validatePublicPort(url: URL): void {
  if (url.port && !allowedPort(Number(url.port))) throw new Error('已拒绝非标准网络端口')
}

/** Syntactic check shared between runtimes. The transports also check resolved addresses. */
export function routeUrl(raw: string, base?: string): URL {
  if (!raw.trim()) throw new Error(extra.customRouteAddress)
  let url: URL
  try { url = new URL(raw.trim(), base) }
  catch { throw new Error(extra.customRouteAddress) }
  const host = url.hostname.replace(/\.$/, '')
  const ipv4 = /^\d+\.\d+\.\d+\.\d+$/.test(host)
  const [a, b] = ipv4 ? host.split('.').map(Number) : []
  const privateV4 = ipv4 && (a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) ||
    (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)))
  const publicHost = host.startsWith('[') ? /^\[[23][\da-f]{0,3}:/i.test(host) && !/^\[2001:db8:/i.test(host)
    : host.includes('.') && !LOCAL_SUFFIX.test(host) && !privateV4
  // A line the user added from their own network may keep a private address; its content may not.
  const permitted = permittedLanOrigins.has(url.origin)
  if (!['http:', 'https:'].includes(url.protocol) || !(publicHost || permitted) || url.username || url.password || url.href.length > 4096) {
    throw new Error(extra.customRouteAddress)
  }
  url.hash = ''
  return url
}

export function configRow(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function apiHeaders(value: unknown): Record<string, string> {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) }
    catch { return {} }
  }
  const result: Record<string, string> = {}
  for (const [key, raw] of Object.entries(configRow(value))) {
    const name = key.toLowerCase()
    if (!/^[!#$%&'*+.^_`|~\da-z-]+$/.test(name) || /^(?:host|connection|content-length|transfer-encoding|proxy-|x-lumi-|x-forwarded-|x-real-ip$|forwarded$|keep-alive$|te$|trailer$|upgrade$)/.test(name)) continue
    const header = typeof raw === 'string' ? raw.trim() : ''
    const limit = name === 'cookie' || name === 'authorization' ? 16384 : 1024
    if (header && header.length <= limit && /^[\x20-\x7E]+$/.test(header)) result[name] = header
    if (Object.keys(result).length >= 64) break
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)))
}

export function looksLikeRouteAddress(input: string): boolean {
  return /^https?:\/\//i.test(input) || /^(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+\.?(?=[:/?#]|$)/u.test(input)
}

export function inputRouteAddress(input: string): URL {
  if (!looksLikeRouteAddress(input) || /[\s\\]/u.test(input)) throw new Error(extra.customRouteAddress)
  return routeUrl(/^https?:\/\//i.test(input) ? input : 'https://' + input)
}

export const isNonVodCms = (url: URL): boolean => /\/api\.php\/provide\/(?:art|actor|role|manga|website|comment)(?:\/|$)/i.test(url.pathname)

export function cmsEndpoint(address: URL): URL {
  const endpoint = routeUrl(address.href)
  endpoint.pathname = endpoint.pathname.replace(/(\/api\.php\/[^/]+\/vod(?:\/[^/]+\/[^/]+)*?)\/ac\/(?:list|detail|videolist)(?=\/|$)/i, '$1')
  for (const name of ['ac', 'wd', 'ids', 'pg']) endpoint.searchParams.delete(name)
  return endpoint
}

const hrefPattern = /\bhref\s*=\s*["']([^"'<>\s]+)["']/gi

export function publishedCmsEndpoints(document: string, page: URL): URL[] {
  const endpoints = new Map<string, URL>()
  const absolute = /(?:https?:\/\/|\/\/)[^\s<>"'`]{1,4096}/gi
  const candidates = function* () {
    for (const [url] of document.matchAll(absolute)) yield url
    for (const [, href] of document.matchAll(hrefPattern)) if (href?.startsWith('/')) yield href
  }
  for (const value of candidates()) {
    if (!/\/api\.php\/(?:provide|seacms|seaxml)\/vod(?:[/?#]|$)/i.test(value)) continue
    try {
      const url = cmsEndpoint(routeUrl(value.replace(/&amp;|&#38;/gi, '&'), page.href))
      if (/\/api\.php\/(?:provide|seacms|seaxml)\/vod(?:\/|$)/i.test(url.pathname)) endpoints.set(url.href, url)
      if (endpoints.size >= 16) break
    } catch { /* An invalid advertised address does not block the other candidates. */ }
  }
  const standard = (url: URL) => /\/provide\/vod\/?$/i.test(url.pathname) && !url.searchParams.has('at')
  return [...endpoints.values()].sort((a, b) => Number(standard(b)) - Number(standard(a))).slice(0, 4)
}

export function publishedCmsHelp(document: string, page: URL): URL | undefined {
  for (const [, href] of document.matchAll(hrefPattern)) {
    if (!/(?:^|\/)(?:help|api|caiji)(?:\.html)?\/?(?:[?#]|$)/i.test(href!)) continue
    try {
      const url = routeUrl(href!.replace(/&amp;|&#38;/gi, '&'), page.href)
      if (url.origin === page.origin && url.pathname !== page.pathname) return url
    } catch { /* Continue to the next help link. */ }
  }
  return undefined
}

export function cmsFallbacks(address: URL): URL[] {
  const path = address.pathname.replace(/\/+$/, '')
  const partial = /^(.*?)(\/api\.php)?\/(provide|seacms|seaxml)(?:\/vod)?(\/(?:at(?:\/(?:xml(?:sea)?|json))?|xml(?:sea)?|json))?$/i.exec(path)
  const missingFamily = /^(.*\/api\.php)(?:\/vod)?\/(?:at\/)?(xml(?:sea)?|json)$/i.exec(path)
  const fallbacks = new Set<string>()
  const add = (prefix: string) => {
    fallbacks.add(`${prefix}/provide/vod/`)
    fallbacks.add(`${prefix}/provide/vod/at/xml/`)
    fallbacks.add(`${prefix}/seaxml/vod/at/xml/`)
    fallbacks.add(`${prefix}/seacms/vod/at/xml/`)
    fallbacks.add(`${prefix}/Seacms/vod/`)
  }
  if (partial) {
    const [, prefix, script, family, format] = partial
    const endpoint = `${prefix}${script ?? '/api.php'}/${family}/vod/`
    if (!format) fallbacks.add(endpoint)
    const output = /(?:xmlsea|json)$/i.exec(format ?? '')?.[0].toLowerCase() ?? 'xml'
    fallbacks.add(`${endpoint}at/${output}/`)
    if (format?.toLowerCase() === '/at') fallbacks.add(endpoint)
  } else if (missingFamily) {
    fallbacks.add(`${missingFamily[1]}/provide/vod/at/${missingFamily[2]!.toLowerCase()}/`)
  } else if (/\/api\.php(?:\/vod)?$/i.test(path)) {
    add(path.replace(/\/vod$/i, ''))
  } else if (/\/inc$/i.test(path)) {
    fallbacks.add(path + '/api.php')
  } else if (!path || !path.slice(path.lastIndexOf('/') + 1).includes('.')) {
    add(`${path}/api.php`)
    fallbacks.add(`${path}/inc/api.php`)
    fallbacks.add(`${path}/api.php`)
  }
  return [...fallbacks].flatMap(pathname => {
    const candidate = new URL(address.href)
    candidate.pathname = pathname
    return candidate.href === address.href || candidate.href.length > 4096 ? [] : [candidate]
  })
}
