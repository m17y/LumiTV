import { expect, it } from 'vitest'
import { ShortDramaSource, type ShortSourceRef } from '../src/main/data/short'
import { validId } from '../src/shared/user-state'

const source: ShortSourceRef = { key: 'demo', name: '演示源', api: 'https://example.com/api.php/provide/vod/', priority: 50 }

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
