import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ShortDramaSource, type ShortSourceRef } from '../src/main/data/short'
import { validId } from '../src/shared/user-state'

const source: ShortSourceRef = { key: 'demo', name: '演示源', api: 'https://example.com/api.php/provide/vod/', priority: 50 }

/** 片源失败后的短冷却（一分钟），用例靠它验证「抖一下就重试」和「连败才关小黑屋」 */
const FAILURE_RETRY_MS_MS = 61 * 1000

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'] })
})

afterEach(() => {
  vi.useRealTimers()
})

/** 一个片源的分类表：既有短剧的门类，也有电影分类，还混着擦边内容 */
const CATALOGUE = {
  class: [
    { type_id: 1, type_name: '电影' },
    { type_id: 19, type_name: '古装片' },
    { type_id: 21, type_name: '悬疑片' },
    { type_id: 38, type_name: '短剧' },
    { type_id: 42, type_name: 'AI漫剧' },
    { type_id: 43, type_name: '古装仙侠' },
    { type_id: 50, type_name: '擦边短剧' },
    { type_id: 54, type_name: '爽文短剧' },
  ],
}

const listing = (typeId: string) => ({
  pagecount: 3,
  list: [{
    vod_id: `${typeId}01`,
    vod_name: `条目${typeId}`,
    vod_pic: 'https://pic.example.com/a.jpg',
    vod_year: '2026',
    vod_remarks: '全集',
    type_name: typeId === '42' ? 'AI漫剧' : '短剧',
    vod_play_url: '第1集$https://v.example.com/1.m3u8#第2集$https://v.example.com/2.m3u8',
  }],
})

const make = () => new ShortDramaSource({
  sources: async () => [source],
  fetchText: async url => JSON.stringify(new URL(url).searchParams.has('ac') && new URL(url).searchParams.get('ac') === 'list'
    ? CATALOGUE
    : listing(new URL(url).searchParams.get('t') ?? '0')),
})

it('lists only categories that hold short dramas, named the way the app shows them', async () => {
  const { genres } = await make().filters()
  expect(genres).toEqual(['短剧', 'AI动漫', '古装', '逆袭'])
  // 电影分类和擦边分类都不能借「古装」「悬疑」这些字混进来
  expect(genres).not.toContain('悬疑')
})

it('asks the source for the category the genre names, never for a movie category', async () => {
  const asked: string[] = []
  const driven = new ShortDramaSource({
    sources: async () => [source],
    fetchText: async url => {
      const params = new URL(url).searchParams
      const t = params.get('t')
      if (params.get('ac') === 'detail' && t) asked.push(t)
      return JSON.stringify(params.get('ac') === 'list' ? CATALOGUE : listing(t ?? '0'))
    },
  })
  await driven.channel({ sort: 'hot', genre: '古装' }, undefined)
  expect(asked).toEqual(['43'])
})

it('carries the source and record in the id so playback can go straight to it', async () => {
  const page = await make().channel({ sort: 'hot' }, undefined)
  expect(page.items.length).toBeGreaterThan(0)
  expect(page.items[0]!.id).toMatch(/^sd-demo-\d+$/)
  expect(page.items[0]!.type).toBe('short')
  expect(page.items[0]!.episodes).toBe(2)
  expect(() => validId(page.items[0]!.id)).not.toThrow()
})

/** 「短剧」分类建着却一部没有，内容全在同级分类里的那类片源 */
const HOLLOW = {
  class: [
    { type_id: 38, type_name: '短剧' },
    { type_id: 43, type_name: '古装仙侠' },
    { type_id: 45, type_name: '现代都市' },
  ],
}

const hollowListing = (typeId: string) => typeId === '38'
  ? { pagecount: 0, list: [] }
  : { pagecount: 2, list: [{ vod_id: typeId + '9', vod_name: '空档外的' + typeId, type_name: typeId === '43' ? '古装仙侠' : '现代都市', vod_play_url: '第1集$https://v.example.com/1.m3u8#第2集$https://v.example.com/2.m3u8' }] }

it('falls through to a sibling category when the short-drama one is empty', async () => {
  const asked: string[] = []
  const source: ShortSourceRef = { key: 'hollow', name: '空档源', api: 'https://hollow.example.com/api.php/provide/vod/', priority: 50 }
  const driven = new ShortDramaSource({
    sources: async () => [source],
    fetchText: async url => {
      const params = new URL(url).searchParams
      const t = params.get('t') ?? '0'
      if (params.get('ac') === 'detail') asked.push(t)
      return JSON.stringify(params.get('ac') === 'list' ? HOLLOW : hollowListing(t))
    },
  })
  const page = await driven.channel({ sort: 'hot' }, undefined)
  // 先问「短剧」那一档（空），再换同级分类把内容取回来
  expect(asked).toContain('38')
  expect(asked).toContain('43')
  expect(page.items.length).toBeGreaterThan(0)
  expect(page.items[0]!.genres).toContain('古装仙侠')
})

it('does not borrow other categories when a named genre is empty', async () => {
  const asked: string[] = []
  const source: ShortSourceRef = { key: 'hollow', name: '空档源', api: 'https://hollow.example.com/api.php/provide/vod/', priority: 50 }
  const driven = new ShortDramaSource({
    sources: async () => [source],
    fetchText: async url => {
      const params = new URL(url).searchParams
      const t = params.get('t') ?? '0'
      if (params.get('ac') === 'detail') asked.push(t)
      return JSON.stringify(params.get('ac') === 'list' ? HOLLOW : hollowListing(t))
    },
  })
  const page = await driven.channel({ sort: 'hot', genre: '悬疑' }, undefined)
  // 悬疑在这一家没有对应分类：宁可空着，也不拿古装仙侠冒充
  expect(page.items).toEqual([])
  expect(asked).toEqual([])
})

it('gives a dead source no slot, so a lower-ranked source still gets asked', async () => {
  const sources: ShortSourceRef[] = Array.from({ length: 11 }, (_, i) => ({
    key: `s${i}`,
    name: `源${i}`,
    api: `https://s${i}.example.com/api.php/provide/vod/`,
    priority: 100 - i,
  }))
  const asked: string[] = []
  const driven = new ShortDramaSource({
    // 排在最前的那个连不上，排在最后的那个才有内容
    sources: async () => sources,
    fetchText: async url => {
      const host = new URL(url).hostname
      if (host === 's0.example.com') throw new Error('ECONNREFUSED')
      asked.push(host)
      return JSON.stringify(host === 's10.example.com'
        ? (new URL(url).searchParams.get('ac') === 'list' ? CATALOGUE : listing(new URL(url).searchParams.get('t') ?? '0'))
        : (new URL(url).searchParams.get('ac') === 'list' ? { class: [{ type_id: 1, type_name: '电影' }] } : { pagecount: 0, list: [] }))
    },
  })
  const page = await driven.channel({ sort: 'hot' }, undefined)
  expect(page.items.length).toBeGreaterThan(0)
  expect(page.items[0]!.id.startsWith('sd-s10-')).toBe(true)
  expect(asked).not.toContain('s0.example.com')
})

it('stops asking a source that already failed, so the slot goes elsewhere', async () => {
  const sources: ShortSourceRef[] = [
    { key: 'dead', name: '死源', api: 'https://dead.example.com/api.php/provide/vod/', priority: 99 },
    { key: 'alive', name: '活源', api: 'https://alive.example.com/api.php/provide/vod/', priority: 90 },
  ]
  let deadCalls = 0
  const driven = new ShortDramaSource({
    sources: async () => sources,
    fetchText: async url => {
      const host = new URL(url).hostname
      if (host === 'dead.example.com') {
        deadCalls += 1
        throw new Error('ETIMEDOUT')
      }
      const params = new URL(url).searchParams
      return JSON.stringify(params.get('ac') === 'list' ? CATALOGUE : listing(params.get('t') ?? '0'))
    },
  })
  const first = await driven.channel({ sort: 'hot' }, undefined)
  expect(first.items.length).toBeGreaterThan(0)
  expect(deadCalls).toBe(1)
  // 十分钟内不再去问它，免得每次进频道都重等一遍
  const second = await driven.channel({ sort: 'hot' }, undefined)
  expect(second.items.length).toBeGreaterThan(0)
  expect(deadCalls).toBe(1)
})


it('gives a source that stumbled once a quick retry, not a ten-minute exile', async () => {
  const sources: ShortSourceRef[] = [{ key: 'flaky', name: '抖动源', api: 'https://flaky.example.com/api.php/provide/vod/', priority: 90 }]
  let calls = 0
  const driven = new ShortDramaSource({
    sources: async () => sources,
    fetchText: async url => {
      calls += 1
      // 头一次连不上，之后好起来：线路抖一下不该把大源关十分钟
      if (calls === 1) throw new Error('ETIMEDOUT')
      const params = new URL(url).searchParams
      return JSON.stringify(params.get('ac') === 'list' ? CATALOGUE : listing(params.get('t') ?? '0'))
    },
  })
  expect((await driven.channel({ sort: 'hot' }, undefined)).items).toEqual([])
  vi.setSystemTime(new Date(Date.now() + FAILURE_RETRY_MS_MS))
  const page = await driven.channel({ sort: 'hot' }, undefined)
  expect(page.items.length).toBeGreaterThan(0)
})

it('keeps a source that fails over and over on the bench', async () => {
  const sources: ShortSourceRef[] = [{ key: 'dead', name: '死源', api: 'https://dead.example.com/api.php/provide/vod/', priority: 90 }]
  let calls = 0
  const driven = new ShortDramaSource({
    sources: async () => sources,
    fetchText: async () => {
      calls += 1
      throw new Error('ECONNREFUSED')
    },
  })
  for (let i = 0; i < 4; i += 1) {
    await driven.channel({ sort: 'hot' }, undefined)
    vi.setSystemTime(new Date(Date.now() + FAILURE_RETRY_MS_MS))
  }
  // 连败三次之后按十分钟关小黑屋：不再重问
  const before = calls
  await driven.channel({ sort: 'hot' }, undefined)
  expect(calls).toBe(before)
})

