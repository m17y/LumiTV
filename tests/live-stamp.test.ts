import { describe, expect, it } from 'vitest'
import { parseLivePlaylist } from '../src/shared/live'

const list = (rows: string[]) => ['#EXTM3U', ...rows].join('\n')

describe('a list that stamps itself with a date', () => {
  it('leaves the timestamp entry out of the wall', () => {
    const parsed = parseLivePlaylist(list([
      '#EXTINF:-1 tvg-name="CCTV-1" group-title="更新时间",2026-08-27 14:06:22',
      'http://example.test/one.m3u8',
      '#EXTINF:-1 tvg-name="CCTV-1" group-title="央视",CCTV-1',
      'http://example.test/two.m3u8',
    ]), 'http://example.test/list.m3u')
    expect(parsed.channels.map(channel => channel.name)).toEqual(['CCTV-1'])
    expect(parsed.groups.map(group => group.name)).toEqual(['央视'])
  })

  it('keeps a channel whose name only starts with a year', () => {
    const parsed = parseLivePlaylist(list([
      '#EXTINF:-1 group-title="其他",2026 跨年晚会',
      'http://example.test/three.m3u8',
    ]), 'http://example.test/list.m3u')
    expect(parsed.channels.map(channel => channel.name)).toEqual(['2026 跨年晚会'])
  })
})
