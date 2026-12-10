import { md5Hex } from '../../shared/hash'
import { MAX_COMMENT_TEXT_LENGTH, MAX_COMMENTS_PER_EPISODE, type DanmuTuple, type RawDanmuComment } from './types'

export function md5(input: string | Uint8Array): string {
  return md5Hex(input)
}

const HTML_ENTITY_MAP: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

export function decodeHtmlEntities(input: string): string {
  if (!input || !input.includes('&')) return input
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity[0] === '#') {
      const code = entity[1]?.toLowerCase() === 'x'
        ? parseInt(entity.slice(2), 16)
        : parseInt(entity.slice(1), 10)
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code) } catch { return full }
      }
      return full
    }
    return HTML_ENTITY_MAP[entity.toLowerCase()] ?? full
  })
}

export function rgbToInt(rgb?: { r?: number; g?: number; b?: number } | null): number {
  if (!rgb || typeof rgb !== 'object') return -1
  const r = Number(rgb.r), g = Number(rgb.g), b = Number(rgb.b)
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return -1
  return ((Math.max(0, Math.min(255, Math.round(r))) << 16) |
    (Math.max(0, Math.min(255, Math.round(g))) << 8) |
    Math.max(0, Math.min(255, Math.round(b)))) >>> 0
}

export function parseColorInt(value: unknown, fallback = 0xffffff): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 0xffffff) {
    return Math.floor(value)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return fallback
    if (trimmed.startsWith('#')) {
      const hex = trimmed.slice(1)
      if (/^[0-9a-f]{6}$/i.test(hex)) return parseInt(hex, 16)
      if (/^[0-9a-f]{8}$/i.test(hex)) return parseInt(hex.slice(2), 16)
      return fallback
    }
    if (/^0x[0-9a-f]{6,8}$/i.test(trimmed)) {
      const hex = trimmed.slice(2)
      return parseInt(hex.length === 8 ? hex.slice(2) : hex, 16)
    }
    const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+)?\s*\)$/i.exec(trimmed)
    if (rgbMatch) {
      const rgb = rgbToInt({ r: Number(rgbMatch[1]), g: Number(rgbMatch[2]), b: Number(rgbMatch[3]) })
      return rgb >= 0 ? rgb : fallback
    }
    if (/^[0-9a-f]{6}$/i.test(trimmed)) {
      const parsed = parseInt(trimmed, 16)
      return Number.isFinite(parsed) ? parsed : fallback
    }
    if (/^[0-9a-f]{8}$/i.test(trimmed)) {
      const parsed = parseInt(trimmed.slice(2), 16)
      return Number.isFinite(parsed) ? parsed : fallback
    }
    const parsed = parseInt(trimmed, 10)
    return Number.isFinite(parsed) && parsed >= 0 && parsed <= 0xffffff ? parsed : fallback
  }
  return fallback
}

export function normalizeMode(mode: number): 1 | 4 | 5 {
  if (mode === 4) return 4
  if (mode === 5) return 5
  return 1
}

function readVarint(bytes: Uint8Array, offset: number): [number, number] {
  let result = 0n
  let shift = 0n
  let pos = offset
  while (pos < bytes.length && shift < 64n) {
    const b = bytes[pos++]!
    result |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) break
    shift += 7n
  }
  return [Number(result), pos]
}

function readLengthDelimited(bytes: Uint8Array, offset: number): [Uint8Array, number] {
  const [length, start] = readVarint(bytes, offset)
  const end = Math.min(bytes.length, start + Math.max(0, length))
  return [bytes.subarray(start, end), end]
}

function skipField(bytes: Uint8Array, offset: number, wireType: number): number {
  switch (wireType) {
    case 0: return readVarint(bytes, offset)[1]
    case 1: return offset + 8
    case 2: return readLengthDelimited(bytes, offset)[1]
    case 5: return offset + 4
    default: return -1
  }
}

const utf8Decoder = new TextDecoder('utf-8')

export function parseBilibiliDanmakuBytes(bytes: Uint8Array): RawDanmuComment[] {
  const out: RawDanmuComment[] = []
  let offset = 0
  while (offset < bytes.length) {
    const [key, afterKey] = readVarint(bytes, offset)
    const fieldNumber = key >>> 3
    const wireType = key & 0x07
    offset = afterKey
    if (fieldNumber !== 1 || wireType !== 2) {
      const skipped = skipField(bytes, offset, wireType)
      if (skipped <= offset || skipped > bytes.length) break
      offset = skipped
      continue
    }
    const [msgBytes, nextOffset] = readLengthDelimited(bytes, offset)
    offset = nextOffset
    let inner = 0
    let progress = 0
    let mode = 1
    let color = 0xffffff
    let content = ''
    let likes = 0
    while (inner < msgBytes.length) {
      const [tag, afterTag] = readVarint(msgBytes, inner)
      const fn = tag >>> 3
      const wt = tag & 0x07
      inner = afterTag
      if (wt === 0) {
        const [val, next] = readVarint(msgBytes, inner)
        inner = next
        if (fn === 2) progress = val
        else if (fn === 3) mode = val
        else if (fn === 5) color = val
        else if (fn === 15) likes = val
      } else if (wt === 2) {
        const [valBytes, next] = readLengthDelimited(msgBytes, inner)
        inner = next
        if (fn === 7) content = utf8Decoder.decode(valBytes)
      } else {
        const skipped = skipField(msgBytes, inner, wt)
        if (skipped <= inner || skipped > msgBytes.length) break
        inner = skipped
      }
    }
    if (content) {
      out.push({
        time: Math.max(0, progress / 1000),
        mode: normalizeMode(mode),
        color: parseColorInt(color),
        text: content,
        likes,
      })
    }
  }
  return out
}

interface ProtoField {
  number: number
  wireType: number
  bytes?: Uint8Array
  value?: string
}

function parseIqiyiProtoFields(bytes: Uint8Array): ProtoField[] {
  const fields: ProtoField[] = []
  let offset = 0
  while (offset < bytes.length) {
    const [key, afterKey] = readVarint(bytes, offset)
    offset = afterKey
    const number = key >>> 3
    const wireType = key & 7
    if (number === 0) break
    if (wireType === 0) {
      const [val, next] = readVarint(bytes, offset)
      fields.push({ number, wireType, value: String(val) })
      offset = next
    } else if (wireType === 1) {
      offset += 8
    } else if (wireType === 2) {
      const [raw, next] = readLengthDelimited(bytes, offset)
      fields.push({ number, wireType, bytes: raw, value: utf8Decoder.decode(raw) })
      offset = next
    } else if (wireType === 5) {
      offset += 4
    } else {
      break
    }
  }
  return fields
}

export function parseIqiyiProtoDanmu(bytes: Uint8Array): RawDanmuComment[] {
  const out: RawDanmuComment[] = []
  const fields = parseIqiyiProtoFields(bytes)
  for (const field of fields) {
    if (field.number !== 6 || !field.bytes) continue
    const block = parseIqiyiProtoFields(field.bytes)
    const blockShowTime = block.find(f => f.number === 1)?.value ?? '0'
    for (const itemField of block) {
      if (itemField.number !== 2 || !itemField.bytes) continue
      const item = parseIqiyiProtoFields(itemField.bytes)
      const content = item.find(f => f.number === 2)?.value
      if (!content) continue
      const showTime = parseFloat(item.find(f => f.number === 6)?.value || blockShowTime || '0')
      const colorHex = item.find(f => f.number === 8)?.value || 'ffffff'
      const likeCount = parseInt(item.find(f => f.number === 14)?.value || '0', 10) || 0
      out.push({
        time: Number.isFinite(showTime) && showTime >= 0 ? showTime : 0,
        mode: 1,
        color: parseColorInt(colorHex),
        text: decodeHtmlEntities(content),
        likes: likeCount,
      })
    }
  }
  return out
}

export function parseIqiyiXmlDanmu(xml: string): RawDanmuComment[] {
  const extract = (tag: string): string[] => {
    const reg = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g')
    const res: string[] = []
    let match: RegExpExecArray | null
    while ((match = reg.exec(xml)) !== null) res.push(match[1] ?? '')
    return res
  }
  const contents = extract('content')
  const showTimes = extract('showTime')
  const colors = extract('color')
  const likes = extract('likeCount')
  const out: RawDanmuComment[] = []
  for (let i = 0; i < contents.length; i++) {
    const text = decodeHtmlEntities(contents[i] ?? '').trim()
    if (!text) continue
    const t = parseFloat(showTimes[i] ?? '0')
    out.push({
      time: Number.isFinite(t) && t >= 0 ? t : 0,
      mode: 1,
      color: parseColorInt(colors[i] ?? 'ffffff'),
      text,
      likes: parseInt(likes[i] ?? '0', 10) || 0,
    })
  }
  return out
}

export function parseIqiyiDecompressedPayload(payload: Uint8Array): RawDanmuComment[] {
  if (!payload.length) return []
  if (payload[0] === 60) return parseIqiyiXmlDanmu(utf8Decoder.decode(payload))
  return parseIqiyiProtoDanmu(payload)
}

export function timeToSeconds(raw: string): number {
  if (!raw) return 0
  const parts = raw.trim().split(':').map(Number)
  if (parts.some(n => !Number.isFinite(n) || n < 0)) return 0
  if (parts.length === 3) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!
  if (parts.length === 2) return parts[0]! * 60 + parts[1]!
  return parts[0] ?? 0
}

export function normalizeAndThinDanmu(
  raw: RawDanmuComment[],
  maxComments = MAX_COMMENTS_PER_EPISODE,
): { comments: DanmuTuple[]; totalRaw: number } {
  const totalRaw = raw.length
  if (!totalRaw) return { comments: [], totalRaw: 0 }

  const bucketSeen = new Map<string, RawDanmuComment>()
  for (const item of raw) {
    if (!Number.isFinite(item.time) || item.time < 0) continue
    const cleanText = item.text.replace(/[\r\n\t]+/g, ' ').trim()
    if (!cleanText) continue
    const text = cleanText.length > MAX_COMMENT_TEXT_LENGTH
      ? cleanText.slice(0, MAX_COMMENT_TEXT_LENGTH)
      : cleanText
    const bucket = Math.floor(item.time / 30)
    const key = `${bucket}:${text}`
    const existing = bucketSeen.get(key)
    if (!existing) {
      bucketSeen.set(key, {
        time: Math.round(item.time * 100) / 100,
        mode: normalizeMode(item.mode),
        color: parseColorInt(item.color),
        text,
        likes: item.likes ?? 0,
      })
    } else {
      if (item.time < existing.time) existing.time = Math.round(item.time * 100) / 100
      if ((item.likes ?? 0) > (existing.likes ?? 0)) {
        existing.likes = item.likes
        existing.color = parseColorInt(item.color)
      }
    }
  }

  const deduped = Array.from(bucketSeen.values()).sort((a, b) => a.time - b.time)
  let selected = deduped
  if (maxComments > 0 && deduped.length > maxComments) {
    const interval = deduped.length / maxComments
    selected = new Array<RawDanmuComment>(maxComments)
    for (let i = 0; i < maxComments; i++) {
      selected[i] = deduped[Math.floor(i * interval)]!
    }
  }

  const comments: DanmuTuple[] = selected.map(c => [c.time, c.mode, c.color, c.text])
  return { comments, totalRaw }
}
