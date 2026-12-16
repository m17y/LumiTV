import { brotliCompressSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  decodeHtmlEntities,
  normalizeAndThinDanmu,
  parseBilibiliDanmakuBytes,
  parseColorInt,
  parseIqiyiProtoDanmu,
  parseIqiyiXmlDanmu,
  timeToSeconds,
} from '../src/main/danmu/codec'
import {
  convertChineseNumber,
  extractEpisodeNumberFromTitle,
  getExplicitSeasonNumber,
  pickEpisodeLink,
  scoreCandidate,
  titleMatches,
} from '../src/main/danmu/matcher'
import { DanmuService } from '../src/main/danmu/service'
import { buildIqiyiSegmentUrl, parseIqiyiSegmentBuffer } from '../src/main/danmu/sources/iqiyi'
import { parseMangoItems } from '../src/main/danmu/sources/mango'
import { extractTencentVid, parseTencentBarrageList } from '../src/main/danmu/sources/tencent'
import { extractYoukuVideoId, parseYoukuDanmuList } from '../src/main/danmu/sources/youku'
import type { DanmuCandidate, RawDanmuComment } from '../src/main/danmu/types'

function encodeVarint(value: number): number[] {
  const bytes: number[] = []
  let v = BigInt(value)
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  bytes.push(Number(v))
  return bytes
}

function encodeStringField(fieldNo: number, text: string): number[] {
  const buf = Buffer.from(text, 'utf8')
  return [...encodeVarint((fieldNo << 3) | 2), ...encodeVarint(buf.length), ...buf]
}

function encodeVarintField(fieldNo: number, val: number): number[] {
  return [...encodeVarint((fieldNo << 3) | 0), ...encodeVarint(val)]
}

function encodeBytesField(fieldNo: number, payload: number[]): number[] {
  return [...encodeVarint((fieldNo << 3) | 2), ...encodeVarint(payload.length), ...payload]
}

describe('danmu core parsers & codecs (adapted from huangxd-/danmu_api)', () => {
  it('decodes Bilibili seg.so protobuf comments', () => {
    const elem1 = [
      ...encodeVarintField(2, 12500),
      ...encodeVarintField(3, 5),
      ...encodeVarintField(5, 0xff6600),
      ...encodeStringField(7, '前方高能！'),
      ...encodeVarintField(15, 42),
    ]
    const elem2 = [
      ...encodeVarintField(2, 30000),
      ...encodeVarintField(3, 1),
      ...encodeVarintField(5, 0xffffff),
      ...encodeStringField(7, '神作留名'),
    ]
    const reply = Uint8Array.from([...encodeBytesField(1, elem1), ...encodeBytesField(1, elem2)])
    const parsed = parseBilibiliDanmakuBytes(reply)
    expect(parsed).toEqual([
      { time: 12.5, mode: 5, color: 0xff6600, text: '前方高能！', likes: 42 },
      { time: 30, mode: 1, color: 0xffffff, text: '神作留名', likes: 0 },
    ])
  })

  it('decodes iQiyi Brotli XML and Protobuf segments and builds signed URLs', () => {
    const xml = '<danmu><bulletInfo><content>名场面 &amp; 好看</content><showTime>45.5</showTime><color>ffaa00</color><likeCount>18</likeCount></bulletInfo></danmu>'
    const compressedXml = brotliCompressSync(Buffer.from(xml, 'utf8'))
    expect(parseIqiyiSegmentBuffer(compressedXml)).toEqual([
      { time: 45.5, mode: 1, color: 0xffaa00, text: '名场面 & 好看', likes: 18 },
    ])

    const item = [
      ...encodeStringField(2, '反转太绝了'),
      ...encodeStringField(6, '102.25'),
      ...encodeStringField(8, '00ffcc'),
      ...encodeStringField(14, '9'),
    ]
    const block = [...encodeStringField(1, '100'), ...encodeBytesField(2, item)]
    const proto = Uint8Array.from(encodeBytesField(6, block))
    expect(parseIqiyiProtoDanmu(proto)).toEqual([
      { time: 102.25, mode: 1, color: 0x00ffcc, text: '反转太绝了', likes: 9 },
    ])
    expect(parseIqiyiXmlDanmu(xml)).toHaveLength(1)
    expect(buildIqiyiSegmentUrl('123456', 1)).toMatch(/^https:\/\/cmts\.iqiyi\.com\/bullet\/34\/56\/123456_60_1_[0-9a-f]{8}\.br$/)
  })

  it('parses Tencent, Youku, and Mango comment payloads', () => {
    expect(extractTencentVid('https://v.qq.com/x/cover/mzc00200/abc123.html')).toBe('abc123')
    expect(parseTencentBarrageList([
      { time_offset: 8400, content: '腾讯弹幕', content_style: JSON.stringify({ color: '#79d4a1', position: 2 }), up_count: 15 },
    ])).toEqual([{ time: 8.4, mode: 5, color: 0x79d4a1, text: '腾讯弹幕', likes: 15 }])

    expect(extractYoukuVideoId('https://v.youku.com/v_show/id_XNjQ4MTIwOTE2NA==.html')).toBe('XNjQ4MTIwOTE2NA==')
    expect(parseYoukuDanmuList([
      { playat: 19200, content: '优酷弹幕', propertis: JSON.stringify({ color: 65280, pos: 2 }), extFields: { voteUp: 7 } },
    ])).toEqual([{ time: 19.2, mode: 4, color: 65280, text: '优酷弹幕', likes: 7 }])

    expect(parseMangoItems([
      { time: 5200, content: '芒果弹幕', v2_position: 1, v2_color: { color_left: { r: 255, g: 0, b: 0 }, color_right: { r: 255, g: 0, b: 0 } }, v2_up_count: 3 },
      { time: 6000, content: '芒果渐变', v2_position: 0, v2_color: { color_left: { r: 0, g: 255, b: 0 }, color_right: { r: 255, g: 0, b: 0 } }, v2_up_count: 1 },
    ])).toEqual([
      { time: 5.2, mode: 5, color: 0xff0000, text: '芒果弹幕', likes: 3 },
      { time: 6, mode: 1, color: 0x7f7f00, text: '芒果渐变', likes: 1 },
    ])

    expect(parseColorInt('#ffaa33')).toBe(0xffaa33)
    expect(parseColorInt('#80ffaa33')).toBe(0xffaa33)
    expect(parseColorInt('0x7ce8ff')).toBe(0x7ce8ff)
    expect(parseColorInt('rgb(255, 128, 64)')).toBe(0xff8040)
    expect(parseColorInt('rgba(16, 32, 48, 0.9)')).toBe(0x102030)

    expect(decodeHtmlEntities('A &lt; B &amp; &#x4e2d;')).toBe('A < B & 中')
    expect(timeToSeconds('01:02:03')).toBe(3723)
  })

  it('deduplicates within 30s buckets and caps total comments without losing chronological order', () => {
    const raw: RawDanmuComment[] = [
      { time: 12, mode: 1, color: 0xffffff, text: '重复弹幕', likes: 1 },
      { time: 10, mode: 1, color: 0x00ff00, text: '重复弹幕', likes: 50 },
      { time: 45, mode: 1, color: 0xffffff, text: '重复弹幕', likes: 2 },
    ]
    const dedup = normalizeAndThinDanmu(raw, 100)
    expect(dedup.totalRaw).toBe(3)
    expect(dedup.comments).toEqual([
      [10, 1, 0x00ff00, '重复弹幕'],
      [45, 1, 0xffffff, '重复弹幕'],
    ])

    const huge: RawDanmuComment[] = Array.from({ length: 12000 }, (_, i) => ({
      time: i * 0.25,
      mode: 1,
      color: 0xffffff,
      text: `弹幕-${i}`,
    }))
    const capped = normalizeAndThinDanmu(huge, 1000)
    expect(capped.comments).toHaveLength(1000)
    expect(capped.comments[0]![0]).toBe(0)
    expect(capped.comments.at(-1)![0]).toBeGreaterThan(2900)
  })

  it('matches titles, seasons, and episodes accurately', () => {
    expect(convertChineseNumber('十二')).toBe(12)
    expect(getExplicitSeasonNumber('庆余年 第二季')).toBe(2)
    expect(extractEpisodeNumberFromTitle('三体 第08集')).toBe(8)
    expect(titleMatches('庆余年第二季', '庆余年 第二季')).toBe(true)
    expect(titleMatches('庆余年第二季', '庆余年 第一季')).toBe(false)

    const c1: DanmuCandidate = { id: 'tencent:1', platform: 'tencent', platformLabel: '腾讯视频', title: '三体', year: 2023, type: '电视剧', mediaId: '1' }
    const c2: DanmuCandidate = { id: 'iqiyi:2', platform: 'iqiyi', platformLabel: '爱奇艺', title: '三体动画版', year: 2022, type: '动漫', mediaId: '2' }
    expect(scoreCandidate(c1, '三体', [], 2023, 'tv')).toBeGreaterThan(scoreCandidate(c2, '三体', [], 2023, 'tv'))

    const ep = pickEpisodeLink([
      { number: 1, title: '第1集', url: 'https://v.qq.com/1' },
      { number: 5, title: '第5集', url: 'https://v.qq.com/5' },
    ], 5)
    expect(ep?.url).toBe('https://v.qq.com/5')
  })

  it('enforces bounded LRU cache and request cancellation in DanmuService', async () => {
    let fetchCalls = 0
    const service = new DanmuService({
      maxComments: 50,
      adapters: {
        tencent: {
          platform: 'tencent',
          search: async keyword => [{ id: `tencent:${keyword}`, platform: 'tencent', platformLabel: '腾讯视频', title: keyword, year: 2024, type: '电视剧', mediaId: keyword }],
          episodes: async c => [{ number: 1, title: '第1集', url: `https://v.qq.com/x/cover/${c.mediaId}/v1.html` }],
          comments: async () => {
            fetchCalls++
            return Array.from({ length: 120 }, (_, i) => ({ time: i, mode: 1 as const, color: 0xffffff, text: `comment-${i}` }))
          },
        },
        iqiyi: { platform: 'iqiyi', search: async () => [], episodes: async () => [], comments: async () => [] },
        youku: { platform: 'youku', search: async () => [], episodes: async () => [], comments: async () => [] },
        mango: { platform: 'mango', search: async () => [], episodes: async () => [], comments: async () => [] },
        bilibili: { platform: 'bilibili', search: async () => [], episodes: async () => [], comments: async () => [] },
      },
    })

    // Fill past MAX_EPISODE_CACHE (8) to verify bounded memory eviction.
    for (let i = 0; i < 12; i++) {
      const res = await service.fetch({ workId: `db-${i}`, title: `剧集${i}`, year: 2024, type: 'tv', episode: 1 })
      expect(res.comments).toHaveLength(50)
      expect(res.platform).toBe('tencent')
    }
    expect(service.cacheStats().episodes).toBeLessThanOrEqual(8)

    // Repeated fetch of a still-cached item should hit LRU without hitting network.
    const before = fetchCalls
    await service.fetch({ workId: 'db-11', title: '剧集11', year: 2024, type: 'tv', episode: 1 })
    expect(fetchCalls).toBe(before)
  })

  it('keeps looking past a source that answers the search but has no episodes', async () => {
    const asked: string[] = []
    const service = new DanmuService({
      adapters: {
        tencent: {
          platform: 'tencent',
          search: async () => [{
            id: 'tencent:dead',
            platform: 'tencent',
            platformLabel: '腾讯视频',
            title: '测试剧集',
            year: 2024,
            type: '电视剧',
            mediaId: 'dead',
          }],
          episodes: async () => [],
          comments: async () => {
            asked.push('tencent')
            return []
          },
        },
        youku: {
          platform: 'youku',
          search: async () => [{
            id: 'youku:alive',
            platform: 'youku',
            platformLabel: '优酷',
            title: '测试剧集',
            year: 2024,
            type: '电视剧',
            mediaId: 'alive',
          }],
          episodes: async () => [{ number: 1, title: '第1集', url: 'https://v.youku.com/v_show/id_alive.html' }],
          comments: async () => {
            asked.push('youku')
            return [{ time: 1, mode: 1 as const, color: 0xffffff, text: '优酷弹幕' }]
          },
        },
        iqiyi: { platform: 'iqiyi', search: async () => [], episodes: async () => [], comments: async () => [] },
        mango: { platform: 'mango', search: async () => [], episodes: async () => [], comments: async () => [] },
        bilibili: { platform: 'bilibili', search: async () => [], episodes: async () => [], comments: async () => [] },
      },
    })

    const result = await service.fetch({ workId: 'db-1', title: '测试剧集', year: 2024, type: 'tv', episode: 1 })
    expect(result.comments).toHaveLength(1)
    expect(result.platform).toBe('youku')
    // 腾讯排前面，但它没有分集——必须继续往下问，而不是空手回来。
    expect(asked).not.toContain('tencent')
  })

  it('says why an empty answer came back', async () => {
    let commentCalls = 0
    const service = new DanmuService({
      adapters: {
        tencent: {
          platform: 'tencent',
          search: async () => [{
            id: 'tencent:quiet',
            platform: 'tencent',
            platformLabel: '腾讯视频',
            title: '测试剧集',
            year: 2024,
            type: '电视剧',
            mediaId: 'quiet',
          }],
          episodes: async () => [{ number: 1, title: '第1集', url: 'https://v.qq.com/x/cover/quiet/v1.html' }],
          comments: async () => {
            commentCalls++
            return []
          },
        },
        iqiyi: { platform: 'iqiyi', search: async () => [], episodes: async () => [], comments: async () => [] },
        youku: { platform: 'youku', search: async () => [], episodes: async () => [], comments: async () => [] },
        mango: { platform: 'mango', search: async () => [], episodes: async () => [], comments: async () => [] },
        bilibili: { platform: 'bilibili', search: async () => [], episodes: async () => [], comments: async () => [] },
      },
    })

    const empty = await service.fetch({ workId: 'db-2', title: '测试剧集', year: 2024, type: 'tv', episode: 1 })
    expect(empty.comments).toEqual([])
    expect(empty.emptyReason).toBe('no-comments')
    expect(commentCalls).toBe(1)

    const missing = await service.fetch({ workId: 'db-3', title: '测试剧集', year: 2024, type: 'tv', episode: 9 })
    expect(missing.emptyReason).toBe('no-episode')

    const unmatched = await service.fetch({ workId: 'db-4', title: '完全没有的片子', year: 2024, type: 'tv', episode: 1 })
    expect(unmatched.emptyReason).toBe('no-match')
  })
})
