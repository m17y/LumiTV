import { describe, expect, it } from 'vitest'
import {
  hongguoDetailUrl, hongguoListUrl, hongguoPreviewUrl, hongguoRouterData, hongguoSiteUrl, parseHongguoDetail, parseHongguoList,
} from '../src/shared/hongguo'

const page = (loaderData: unknown) => '<html><body><script>window._ROUTER_DATA = ' + JSON.stringify({ loaderData, errors: null }) + ';</script></body></html>'

const catalog = page({
  'category_$': {
    pagination: { total: 800, pageNum: 2, pageSize: 24, totalPages: 34 },
    recommendList: [
      {
        series_id: '7716027118269778969', series_name: '闪婚老公动了心',
        series_cover: 'https://p3-novel.byteimg.com/novel-pic/ac13.image', series_intro: '为了让病中的爷爷安心…',
        tags: ['爱情', '都市爱情', '先婚后爱'], episode_cnt: 84, accessible_episode_cnt: 3, rating: 9.4,
      },
      { series_id: '', series_name: '没有 id 的行会被丢掉' },
      { series_id: '7530119479875882009', series_name: '第二部', episode_cnt: 53 },
    ],
  },
})

const detail = page({
  detail_page: {
    seriesDetail: {
      series_id: '7628202881140657177', series_name: '万妖图录传第二季', series_cover: 'https://p3.example/cover.image',
      series_intro: '姜月初一朝醒来…', tags: ['玄幻', '时空穿梭'], episode_cnt: 53, accessible_episode_cnt: 3,
      vid_list: ['v1_yX1bhWnZAx24XdXfgde0osHJbC8', 'v1_bKO6Odt-f4f5eBSrP_lc9e1Xcvo', 'bad-id'],
    },
    seriesSocialInfo: { rating: 9 },
  },
})

describe('reading the Hongguo web pages', () => {
  it('finds the router payload even with scripts after it', () => {
    expect(hongguoRouterData(catalog)).toHaveProperty('loaderData')
    expect(hongguoRouterData('<html>no data here</html>')).toEqual({})
    expect(hongguoRouterData('<script>window._ROUTER_DATA = {broken;</script>')).toEqual({})
  })

  it('turns a category page into series, skipping rows without an id', () => {
    const list = parseHongguoList(catalog)
    expect(list.series.map(entry => entry.title)).toEqual(['闪婚老公动了心', '第二部'])
    expect(list.series[0]).toMatchObject({ id: '7716027118269778969', episodes: 84, freeEpisodes: 3, rating: 9.4 })
    expect(list.series[0]!.tags).toEqual(['爱情', '都市爱情', '先婚后爱'])
    expect(list).toMatchObject({ page: 2, totalPages: 34, total: 800 })
  })

  it('builds preview addresses only for real video ids', () => {
    expect(hongguoPreviewUrl('v1_yX1bhWnZAx24XdXfgde0osHJbC8')).toBe('https://hongguoduanju.com/video/public/v1_yX1bhWnZAx24XdXfgde0osHJbC8/360p.mp4')
    expect(hongguoPreviewUrl('javascript:alert(1)')).toBe('')
    expect(hongguoPreviewUrl('')).toBe('')
  })

  it('lists the episodes the page actually hands out, dropping junk ids', () => {
    const parsed = parseHongguoDetail(detail)
    expect(parsed.title).toBe('万妖图录传第二季')
    expect(parsed.previews.map(entry => entry.episode)).toEqual([1, 2])
    expect(parsed.previews[0]!.url).toContain('/v1_yX1bhWnZAx24XdXfgde0osHJbC8/360p.mp4')
    expect(parsed.rating).toBe(9)
  })

  it('refuses a detail page that carries no series', () => {
    expect(() => parseHongguoDetail(page({ detail_page: {} }))).toThrow(/读不出/)
  })

  it('keeps category keys inside the known set', () => {
    expect(hongguoListUrl('comic-drama', 3)).toBe('https://hongguoduanju.com/category/comic-drama?page=3')
    expect(hongguoListUrl('real-drama')).toBe('https://hongguoduanju.com/category/real-drama')
    expect(hongguoListUrl('../../etc/passwd')).toBe('https://hongguoduanju.com/category/real-drama')
    expect(hongguoDetailUrl('123')).toBe('https://hongguoduanju.com/detail?series_id=123')
    // 送去官网时能直接落到那一部剧；认不出的 id 就回首页。
    expect(hongguoSiteUrl('7716027118269778969')).toBe('https://hongguoduanju.com/detail?series_id=7716027118269778969')
    expect(hongguoSiteUrl()).toBe('https://www.hongguoduanju.com/')
    expect(hongguoSiteUrl('javascript:alert(1)')).toBe('https://www.hongguoduanju.com/')
  })
})
