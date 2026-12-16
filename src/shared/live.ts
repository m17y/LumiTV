/**
 * Live TV playlist parsing, shared by the desktop and mobile runtimes.
 *
 * The Android TV client parses the same formats in `LivePlaylistParser.kt`; both sides must keep
 * the accepted syntax and the merging rules identical or one client plays a list the other rejects.
 *
 * Formats found in the wild:
 * - M3U / M3U8: `#EXTINF` attributes, `#EXTVLCOPT` user-agent/referrer, `#KODIPROP` headers
 * - TXT: `分组,#genre#` followed by `频道名,URL1#URL2$线路名`
 * - Kodi pipe headers appended to any URL: `http://host/a.m3u8|User-Agent=...&Referer=...`
 *
 * Consecutive channels with the same name inside one group merge into a single channel with
 * several failover lines, which is how many IPTV lists publish backup addresses.
 */

export type LiveStreamLine = {
  url: string
  label: string
  userAgent: string
  referer: string
  headers: Record<string, string>
}

export type LiveChannel = {
  id: string
  name: string
  group: string
  logo: string
  number: number
  tvgId: string
  epg: string
  lines: LiveStreamLine[]
}

export type LiveChannelGroup = { name: string; channels: LiveChannel[] }

export type ParsedLivePlaylist = { channels: LiveChannel[]; groups: LiveChannelGroup[]; format: string }

const UNGROUPED = '未分组'

/**
 * 安装包里自带的那份直播清单（`resources/` 下的相对路径）。
 *
 * 手机蜂窝上，远端清单本身就可能一个都拉不下来——那时候有再好的频道也白搭。
 * 这种地址一律就地读，不产生任何网络请求。
 */
export const BUNDLED_LIVE_PREFIX = 'lumi://bundled/'

export function bundledLiveAsset(url: string): string | null {
  if (!url.startsWith(BUNDLED_LIVE_PREFIX)) return null
  const path = url.slice(BUNDLED_LIVE_PREFIX.length)
  if (!/^[a-z0-9][a-z0-9/_.-]*$/i.test(path) || path.includes('..')) return null
  return path
}

export function looksLikeM3u(text: string): boolean {
  const head = text.replace(/^\uFEFF/, '').trimStart()
  return /^#EXTM3U/i.test(head) || /#EXTINF/i.test(head)
}

export function looksLikeTxt(text: string): boolean {
  return text.includes('#genre#')
}

export function parseLivePlaylist(text: string, baseUrl = ''): ParsedLivePlaylist {
  const clean = text.replace(/^\uFEFF/, '')
  if (looksLikeM3u(clean)) return parseM3u(clean, baseUrl)
  if (looksLikeTxt(clean)) return parseTxt(clean, baseUrl)
  if (clean.includes(',')) return parseTxt(clean, baseUrl)
  return parseM3u(clean, baseUrl)
}

export function parseM3u(text: string, baseUrl = ''): ParsedLivePlaylist {
  const out: LiveChannel[] = []
  let name = ''
  let group = ''
  let logo = ''
  let tvgId = ''
  let headerLines: Record<string, string> = {}

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (/^#EXTM3U/i.test(line)) continue
    if (/^#EXTINF:/i.test(line)) {
      const info = parseExtInf(line.slice(line.indexOf(':') + 1))
      name = info.name
      group = info.attributes['group-title'] ?? info.attributes['group'] ?? ''
      logo = info.attributes['tvg-logo'] ?? info.attributes['logo'] ?? ''
      tvgId = info.attributes['tvg-id'] ?? ''
      if (!name) name = info.attributes['tvg-name'] ?? ''
      continue
    }
    if (/^#EXTVLCOPT:/i.test(line)) { applyVlcOption(line.slice(line.indexOf(':') + 1), headerLines); continue }
    if (/^#KODIPROP:/i.test(line)) { applyKodiProperty(line.slice(line.indexOf(':') + 1), headerLines); continue }
    if (line.startsWith('#')) continue

    const { url: rawUrl, headers: pipeHeaders } = splitPipeHeaders(line)
    const resolved = resolveUrl(baseUrl, rawUrl)
    if (!isChannelAddress(rawUrl) || !isUsableLiveUrl(resolved)) { headerLines = {}; continue }
    const headers = { ...headerLines, ...pipeHeaders }
    mergeInto(out, {
      id: '',
      name: name || tvgId || '频道',
      group: group || UNGROUPED,
      logo,
      number: 0,
      tvgId,
      epg: '',
      lines: [{
        url: resolved,
        label: '',
        userAgent: headerValue(headers, 'user-agent'),
        referer: headerValue(headers, 'referer') + headerValue(headers, 'referrer'),
        headers: headersWithoutIdentity(headers),
      }],
    })
    // Some generated M3U files print several failover URLs under one #EXTINF; keeping the pending
    // name joins them into the same channel, and the next #EXTINF overwrites it.
    headerLines = {}
  }
  return finalize(out, 'm3u')
}

export function parseTxt(text: string, baseUrl = ''): ParsedLivePlaylist {
  const out: LiveChannel[] = []
  let group = UNGROUPED
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^\uFEFF/, '')
    if (!line) continue
    if (line.endsWith('#genre#')) {
      group = line.slice(0, -'#genre#'.length).trim().replace(/,+$/, '').trim() || UNGROUPED
      continue
    }
    if (line.startsWith('#')) continue
    const comma = line.indexOf(',')
    if (comma <= 0) continue
    const channelName = line.slice(0, comma).trim()
    const rest = line.slice(comma + 1).trim()
    if (!channelName || !rest) continue

    const lines: LiveStreamLine[] = []
    for (const part of rest.split('#')) {
      const trimmed = part.trim()
      if (!trimmed) continue
      let urlPart = trimmed
      let label = ''
      const dollar = trimmed.lastIndexOf('$')
      if (dollar > 0 && dollar < trimmed.length - 1) {
        label = trimmed.slice(dollar + 1).trim()
        urlPart = trimmed.slice(0, dollar).trim()
      }
      const { url: rawUrl, headers: pipeHeaders } = splitPipeHeaders(urlPart)
      const resolved = resolveUrl(baseUrl, rawUrl)
      if (!isChannelAddress(rawUrl) || !isUsableLiveUrl(resolved)) continue
      lines.push({
        url: resolved,
        label,
        userAgent: headerValue(pipeHeaders, 'user-agent'),
        referer: headerValue(pipeHeaders, 'referer') + headerValue(pipeHeaders, 'referrer'),
        headers: headersWithoutIdentity(pipeHeaders),
      })
    }
    if (!lines.length) continue
    mergeInto(out, { id: '', name: channelName, group: group || UNGROUPED, logo: '', number: 0, tvgId: '', epg: '', lines })
  }
  return finalize(out, 'txt')
}

export function mergeLivePlaylists(playlists: ParsedLivePlaylist[]): ParsedLivePlaylist {
  const all: LiveChannel[] = []
  for (const playlist of playlists) for (const channel of playlist.channels) mergeInto(all, channel)
  return finalize(all, playlists[0]?.format ?? 'playlist')
}

/** Converts `proxy://do=live&type=txt&ext=<base64-url>` into the URL it wraps. */
export function expandProxyLiveUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!/^proxy:\/\//i.test(trimmed)) return trimmed
  const query = trimmed.slice('proxy://'.length).replace(/^\?/, '')
  const ext = queryParams(query)['ext'] ?? ''
  if (!ext) return ''
  const candidates = [urlDecode(ext), decodeBase64(urlDecode(ext)), decodeBase64(ext), urlDecode(urlDecode(ext))]
  for (const candidate of candidates) {
    const value = (candidate ?? '').trim()
    if (/^https?:\/\//i.test(value)) return value
  }
  return ''
}

export function splitPipeHeaders(raw: string): { url: string; headers: Record<string, string> } {
  const pipe = raw.lastIndexOf('|')
  if (pipe < 0 || pipe === raw.length - 1) return { url: raw, headers: {} }
  const query = raw.slice(pipe + 1)
  if (!query.includes('=')) return { url: raw, headers: {} }
  const headers: Record<string, string> = {}
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const key = urlDecode(pair.slice(0, eq)).trim()
    const value = urlDecode(pair.slice(eq + 1)).trim()
    if (key) headers[key] = value
  }
  if (!Object.keys(headers).length) return { url: raw, headers: {} }
  return { url: raw.slice(0, pipe), headers }
}

function parseExtInf(raw: string): { attributes: Record<string, string>; name: string } {
  let inQuotes = false
  let comma = -1
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index]
    if (ch === '"') inQuotes = !inQuotes
    else if (ch === ',' && !inQuotes) { comma = index; break }
  }
  const attrText = comma >= 0 ? raw.slice(0, comma) : raw
  const name = comma >= 0 ? raw.slice(comma + 1).trim() : ''
  const attributes: Record<string, string> = {}
  let i = 0
  while (i < attrText.length) {
    while (i < attrText.length && /\s/.test(attrText[i]!)) i += 1
    const keyStart = i
    while (i < attrText.length && attrText[i] !== '=' && !/\s/.test(attrText[i]!)) i += 1
    if (i >= attrText.length || attrText[i] !== '=') {
      while (i < attrText.length && !/\s/.test(attrText[i]!)) i += 1
      continue
    }
    const key = attrText.slice(keyStart, i).trim().toLowerCase()
    i += 1
    let value: string
    if (i < attrText.length && attrText[i] === '"') {
      i += 1
      const valueStart = i
      while (i < attrText.length && attrText[i] !== '"') i += 1
      value = attrText.slice(valueStart, i)
      if (i < attrText.length) i += 1
    } else {
      const valueStart = i
      while (i < attrText.length && !/\s/.test(attrText[i]!)) i += 1
      value = attrText.slice(valueStart, i)
    }
    if (key) attributes[key] = value
  }
  return { attributes, name }
}

function applyVlcOption(option: string, headers: Record<string, string>): void {
  const eq = option.indexOf('=')
  if (eq <= 0) return
  const key = option.slice(0, eq).trim().toLowerCase()
  const value = option.slice(eq + 1).trim()
  if (key.includes('user-agent')) headers['User-Agent'] = value
  else if (key.includes('referrer') || key.includes('referer')) headers.Referer = value
  else if (key.includes('origin')) headers.Origin = value
  else if (key.startsWith('http-')) headers[key.slice('http-'.length)] = value
}

function applyKodiProperty(property: string, headers: Record<string, string>): void {
  const eq = property.indexOf('=')
  if (eq <= 0) return
  const key = property.slice(0, eq).trim().toLowerCase()
  const value = property.slice(eq + 1).trim()
  if (!/stream_headers|manifest_headers|license_key/.test(key)) return
  for (const pair of value.split('&')) {
    const pairEq = pair.indexOf('=')
    if (pairEq <= 0) continue
    const headerKey = pair.slice(0, pairEq).trim()
    const headerValueText = pair.slice(pairEq + 1).trim()
    if (headerKey && headerValueText) headers[headerKey] = headerValueText
  }
}

function mergeInto(out: LiveChannel[], incoming: LiveChannel): void {
  const index = out.findIndex(channel =>
    channel.name.toLowerCase() === incoming.name.toLowerCase() &&
    channel.group.toLowerCase() === incoming.group.toLowerCase())
  if (index < 0) { out.push(incoming); return }
  const existing = out[index]!
  const known = new Set(existing.lines.map(line => line.url))
  const extra = incoming.lines.filter(line => !known.has(line.url))
  out[index] = {
    ...existing,
    logo: existing.logo || incoming.logo,
    tvgId: existing.tvgId || incoming.tvgId,
    lines: [...existing.lines, ...extra],
  }
}

/**
 * Community lists often stamp one entry with the moment the list was generated, inside a group
 * of its own. It is metadata rather than a channel: a name that is nothing but a date and time
 * can never be watched, so it is left out of the wall.
 */
const STAMP = /^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/

function finalize(channels: LiveChannel[], format: string): ParsedLivePlaylist {
  let number = 0
  const numbered = channels.filter(channel => !STAMP.test(channel.name.trim())).map(channel => {
    number += 1
    return {
      ...channel,
      id: channel.id || channelId(channel.group, channel.name),
      number: channel.number > 0 ? channel.number : number,
    }
  })
  const grouped = new Map<string, LiveChannel[]>()
  for (const channel of numbered) {
    const key = channel.group || UNGROUPED
    const bucket = grouped.get(key)
    if (bucket) bucket.push(channel)
    else grouped.set(key, [channel])
  }
  const groups: LiveChannelGroup[] = [...grouped].map(([name, list]) => ({ name, channels: list }))
  return { channels: numbered, groups, format }
}

/** Stable per-name id. The TV client derives its own; channels are never synced between them. */
function channelId(group: string, name: string): string {
  const input = group + '|' + name
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return 'ch-' + hash.toString(16).padStart(8, '0')
}

function resolveUrl(baseUrl: string, target: string): string {
  const value = target.trim()
  if (!value) return ''
  if (/^https?:\/\//i.test(value)) return value
  if (value.startsWith('//')) return 'https:' + value
  if (!baseUrl.trim()) return value
  try {
    return new URL(value, baseUrl).toString()
  } catch {
    return value
  }
}

function isUsableLiveUrl(url: string): boolean {
  return /^(https?|rtmp|rtsp):\/\//i.test(url)
}

/**
 * Whether a playlist line is an address at all.
 *
 * A relative path is resolved against the playlist and then looks absolute, so the check has to
 * happen before that: an error page saved as a playlist would otherwise turn into one channel
 * whose "address" is the sentence explaining the failure.
 */
function isChannelAddress(raw: string): boolean {
  if (!raw || /[\s<>"]/.test(raw)) return false
  if (isUsableLiveUrl(raw)) return true
  return /^\.{0,2}\//.test(raw)
}

function headerValue(headers: Record<string, string>, key: string): string {
  const found = Object.keys(headers).find(name => name.toLowerCase() === key.toLowerCase())
  return found ? headers[found]! : ''
}

function headersWithoutIdentity(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (lower === 'user-agent' || lower === 'referer' || lower === 'referrer') continue
    out[key] = value
  }
  return out
}

function queryParams(query: string): Record<string, string> {
  const params: Record<string, string> = {}
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=')
    if (eq > 0) params[urlDecode(pair.slice(0, eq))] = urlDecode(pair.slice(eq + 1))
  }
  return params
}

function urlDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '))
  } catch {
    return value
  }
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Tolerant base64 decode: URL-safe alphabet, missing padding, and junk all resolve to a string. */
function decodeBase64(value: string): string {
  const clean = value.replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/=]/g, '')
  if (!clean) return ''
  let bits = 0
  let buffer = 0
  let out = ''
  for (const ch of clean.replace(/=+$/, '')) {
    const index = BASE64_ALPHABET.indexOf(ch)
    if (index < 0) continue
    buffer = (buffer << 6) | index
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out += String.fromCharCode((buffer >> bits) & 0xff)
    }
  }
  return out
}

/** One built-in live source: a channel list reachable at one of several mirror URLs. */
export type LiveSourceSpec = {
  key: string
  name: string
  enabled: boolean
  priority: number
  urls: string[]
  /**
   * 清单推荐默认用这一档。它出现（也就是清单版本升级）的那一次会把当前源切成它——
   * 老用户的列表里躺着上一版挑的源，不给这个信号就永远看不到新的一份。
   */
  fallback?: boolean
}

export type LiveSourceManifest = { version: number; sources: LiveSourceSpec[] }

/**
 * Reads `resources/live-sources.json`.
 *
 * Mirrors rot and get blocked in different ways on different networks, so a source carries an
 * ordered list of URLs: the client keeps trying until one returns a playlist. Entries that cannot
 * contribute a URL are dropped rather than failing the whole manifest, because one dead source
 * must not cost the user the live tab.
 */
export function parseLiveSourceManifest(text: string): LiveSourceManifest {
  const root = JSON.parse(text) as Record<string, unknown>
  if (!root || typeof root !== 'object') throw new Error('直播源清单格式不正确')
  const version = Number(root.version)
  if (!Number.isFinite(version)) throw new Error('直播源清单缺少 version')
  const rows = Array.isArray(root.sources) ? root.sources : []
  const seen = new Set<string>()
  const sources: LiveSourceSpec[] = []
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue
    const row = raw as Record<string, unknown>
    const key = typeof row.key === 'string' ? row.key.trim() : ''
    const name = typeof row.name === 'string' ? row.name.trim() : ''
    const urls = (Array.isArray(row.urls) ? row.urls : typeof row.url === 'string' ? [row.url] : [])
      .filter((url): url is string => typeof url === 'string')
      .map(url => url.trim())
      // 包内地址（lumi://bundled/…）和远端 http(s) 地址一样是「能取到清单的地方」。
      .filter(url => /^https?:\/\//i.test(url) || bundledLiveAsset(url) !== null)
    if (!key || !name || !urls.length || seen.has(key)) continue
    seen.add(key)
    sources.push({
      key,
      name,
      enabled: row.enabled !== false,
      priority: Number.isFinite(Number(row.priority)) ? Number(row.priority) : 0,
      urls: [...new Set(urls)],
      ...(row.default === true || row.fallback === true ? { fallback: true } : {}),
    })
  }
  if (!sources.length) throw new Error('直播源清单里没有可用条目')
  return { version, sources: sources.sort((a, b) => b.priority - a.priority) }
}

/** The first URL worth trying for a source, used before any of them has been proven. */
export function primaryLiveUrl(spec: LiveSourceSpec): string {
  return spec.urls[0] ?? ''
}


/**
 * 直播流用哪种传输方式播放。
 *
 * m3u8 走 HLS，其余（mp4 / flv 之外的直链）交给 video 元素自己拉。地址里带查询串时也得
 * 认得出来，所以只看 pathname 结尾和 /hls/ 目录，不看整串。
 */
export function liveFormatOf(url: string): 'hls' | 'mp4' {
  let path = url
  try {
    const parsed = new URL(url, 'http://placeholder.invalid')
    path = parsed.pathname
  } catch {
    path = url.split(/[?#]/)[0] ?? url
  }
  return /\.m3u8$/i.test(path) || /\/hls\//i.test(path) ? 'hls' : 'mp4'
}


/**
 * 频道名比对用的键。
 *
 * 两个源对同一个台的写法不一样：一个写 CCTV-1，另一个写 CCTV1；有的还带「高清」尾巴。
 * 换线时按名字去别的源找同一个台，逐字比就永远找不到，所以先剥掉空格、标点、分辨率后缀
 * 再把大小写抹平。加号不能剥：CCTV5+ 是另一个台。
 */
export function channelKey(name: string): string {
  return name
    .trim()
    .toUpperCase()
    .replace(/[\s\-_.·｜|（）()〔〕[\]【】]/g, '')
    .replace(/(高清|超清|蓝光|标清|HD|SD|4K|UHD)$/i, '')
}
