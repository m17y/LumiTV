import { describe, expect, it } from 'vitest'
import { parseSourceItemId, sourceItemId, sourceSearchItem } from '../src/shared/source-search'

describe('source items', () => {
  it('round-trips a route key and a vod id that both contain dashes', () => {
    const id = sourceItemId('lzi-v2', 'abc-123_x')
    expect(id).toBe('sf-lzi-v2_abc-123_x')
    expect(parseSourceItemId(id)).toEqual({ sourceKey: 'lzi-v2', vodId: 'abc-123_x' })
  })

  it('leaves ids of other shelves alone', () => {
    expect(parseSourceItemId('db-12345')).toBeUndefined()
    expect(parseSourceItemId('sd-lzi-9')).toBeUndefined()
    expect(parseSourceItemId('sf-nounderscore')).toBeUndefined()
    expect(parseSourceItemId('sf-_novodid')).toBeUndefined()
  })

  // 没有 type 就没有 playback 的匹配依据，这张卡点进去也播不了，所以宁可不给。
  it('drops a row whose category says nothing about the shelf', () => {
    expect(sourceSearchItem('lzi', { vod_id: 1, vod_name: '庆余年', type_name: '未知分类' }, undefined)).toBeUndefined()
    expect(sourceSearchItem('lzi', { vod_name: '庆余年', type_name: '国产剧' }, undefined)).toBeUndefined()
    expect(sourceSearchItem('lzi', { vod_id: 1, type_name: '国产剧' }, undefined)).toBeUndefined()
  })

  it('keeps the year, remark and artwork a card needs', () => {
    const item = sourceSearchItem('lzi', {
      vod_id: 42, vod_name: '庆余年 第二季', type_name: '国产剧', vod_year: '2024',
      vod_remarks: '更新至36集', vod_pic: 'https://img.example.org/a.jpg',
    }, url => '/art/' + encodeURIComponent(url))
    expect(item).toMatchObject({
      id: 'sf-lzi_42', type: 'tv', title: '庆余年 第二季', year: 2024, status: '更新至36集',
      genres: ['国产剧'], poster: '/art/' + encodeURIComponent('https://img.example.org/a.jpg'),
    })
  })

  it('does not invent a year the row does not have', () => {
    expect(sourceSearchItem('lzi', { vod_id: 7, vod_name: '无名之辈', type_name: '电影' }, undefined)?.year).toBeUndefined()
  })
})
