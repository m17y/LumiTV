import { describe, expect, it } from 'vitest'
import {
  expandProxyLiveUrl, looksLikeM3u, looksLikeTxt, mergeLivePlaylists,
  parseLivePlaylist, parseM3u, parseTxt, splitPipeHeaders,
} from '../src/shared/live'

describe('live playlist parsing', () => {
  it('reads M3U attributes, groups and numbering', () => {
    const playlist = parseM3u([
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="cctv1" tvg-name="CCTV-1" tvg-logo="http://logo/1.png" group-title="央视",CCTV-1 综合',
      'http://a.example/cctv1.m3u8',
      '#EXTINF:-1 group-title="卫视",湖南卫视',
      'http://a.example/hunan.m3u8',
    ].join('\n'))
    expect(playlist.format).toBe('m3u')
    expect(playlist.channels).toHaveLength(2)
    expect(playlist.channels[0]).toMatchObject({ name: 'CCTV-1 综合', group: '央视', logo: 'http://logo/1.png', tvgId: 'cctv1', number: 1 })
    expect(playlist.groups.map(group => group.name)).toEqual(['央视', '卫视'])
  })

  it('merges repeated names in one group into failover lines', () => {
    const playlist = parseM3u([
      '#EXTM3U',
      '#EXTINF:-1 group-title="央视",CCTV-1',
      'http://a.example/1.m3u8',
      '#EXTINF:-1 group-title="央视",CCTV-1',
      'http://b.example/1.m3u8',
    ].join('\n'))
    expect(playlist.channels).toHaveLength(1)
    expect(playlist.channels[0]!.lines.map(line => line.url))
      .toEqual(['http://a.example/1.m3u8', 'http://b.example/1.m3u8'])
  })

  it('joins bare URLs printed under one EXTINF', () => {
    const playlist = parseM3u([
      '#EXTM3U',
      '#EXTINF:-1 group-title="央视",CCTV-1',
      'http://a.example/1.m3u8',
      'http://b.example/1.m3u8',
    ].join('\n'))
    expect(playlist.channels).toHaveLength(1)
    expect(playlist.channels[0]!.lines).toHaveLength(2)
  })

  it('collects EXTVLCOPT, KODIPROP and pipe headers without duplicating identity', () => {
    const playlist = parseM3u([
      '#EXTM3U',
      '#EXTINF:-1 group-title="央视",CCTV-1',
      '#EXTVLCOPT:http-user-agent=Lavf/60',
      '#EXTVLCOPT:http-referrer=http://ref.example/',
      '#KODIPROP:inputstream=inputstream.adaptive',
      '#KODIPROP:inputstream.adaptive.stream_headers=Origin=http://origin.example&X-Token=t',
      'http://a.example/1.m3u8|Referer=http%3A%2F%2Fpipe.example%2F',
    ].join('\n'))
    const line = playlist.channels[0]!.lines[0]!
    expect(line.userAgent).toBe('Lavf/60')
    // Pipe headers win over #EXTVLCOPT, matching the TV client's putAll order.
    expect(line.referer).toBe('http://pipe.example/')
    expect(line.headers).toMatchObject({ Origin: 'http://origin.example', 'X-Token': 't' })
    expect(Object.keys(line.headers).map(key => key.toLowerCase())).not.toContain('user-agent')
  })

  it('keeps the EXTVLCOPT referrer when no pipe header overrides it', () => {
    const playlist = parseM3u([
      '#EXTM3U',
      '#EXTINF:-1,频道',
      '#EXTVLCOPT:http-referrer=http://ref.example/',
      'http://a.example/1.m3u8',
    ].join('\n'))
    expect(playlist.channels[0]!.lines[0]!.referer).toBe('http://ref.example/')
  })

  it('resolves relative URLs against the playlist address', () => {
    const playlist = parseM3u('#EXTM3U\n#EXTINF:-1,频道\n/live/1.m3u8', 'http://host.example/list/tv.m3u')
    expect(playlist.channels[0]!.lines[0]!.url).toBe('http://host.example/live/1.m3u8')
  })

  it('drops entries that are not playable live URLs', () => {
    const playlist = parseM3u([
      '#EXTM3U',
      '#EXTINF:-1,音频',
      'ftp://host.example/a.mp3',
      '#EXTINF:-1,正常',
      'rtmp://host.example/live',
    ].join('\n'))
    expect(playlist.channels.map(channel => channel.name)).toEqual(['正常'])
    expect(playlist.channels[0]!.lines[0]!.url).toBe('rtmp://host.example/live')
  })

  it('reads TXT groups with labelled failover lines', () => {
    const playlist = parseTxt([
      '央视,#genre#',
      'CCTV-1,http://a.example/1.m3u8$主线路#http://b.example/1.m3u8$备用',
      '卫视,#genre#',
      '湖南卫视,http://a.example/hunan.m3u8',
    ].join('\n'))
    expect(playlist.format).toBe('txt')
    expect(playlist.groups.map(group => group.name)).toEqual(['央视', '卫视'])
    expect(playlist.channels[0]!.lines.map(line => line.label)).toEqual(['主线路', '备用'])
    expect(playlist.channels[1]!.group).toBe('卫视')
  })

  it('falls back to the ungrouped bucket when TXT has no genre header', () => {
    const playlist = parseTxt('频道A,http://a.example/a.m3u8')
    expect(playlist.channels[0]!.group).toBe('未分组')
  })

  it('detects format and survives a BOM', () => {
    expect(looksLikeM3u('\uFEFF#EXTM3U\n#EXTINF:-1,a\nhttp://x/1')).toBe(true)
    expect(looksLikeTxt('央视,#genre#')).toBe(true)
    const playlist = parseLivePlaylist('\uFEFF央视,#genre#\nCCTV-1,http://a.example/1.m3u8')
    expect(playlist.channels[0]!.name).toBe('CCTV-1')
  })

  it('keeps channel ids stable for the same group and name', () => {
    const first = parseTxt('央视,#genre#\nCCTV-1,http://a.example/1.m3u8')
    const second = parseTxt('央视,#genre#\nCCTV-1,http://c.example/9.m3u8')
    expect(first.channels[0]!.id).toBe(second.channels[0]!.id)
  })

  it('merges several playlists without duplicating a line', () => {
    const a = parseTxt('央视,#genre#\nCCTV-1,http://a.example/1.m3u8')
    const b = parseTxt('央视,#genre#\nCCTV-1,http://a.example/1.m3u8#http://b.example/1.m3u8')
    const merged = mergeLivePlaylists([a, b])
    expect(merged.channels).toHaveLength(1)
    expect(merged.channels[0]!.lines.map(line => line.url))
      .toEqual(['http://a.example/1.m3u8', 'http://b.example/1.m3u8'])
  })

  it('splits pipe headers and leaves plain URLs alone', () => {
    expect(splitPipeHeaders('http://a.example/1.m3u8')).toEqual({ url: 'http://a.example/1.m3u8', headers: {} })
    expect(splitPipeHeaders('http://a.example/1.m3u8|User-Agent=abc&Referer=http%3A%2F%2Fr%2F')).toEqual({
      url: 'http://a.example/1.m3u8',
      headers: { 'User-Agent': 'abc', Referer: 'http://r/' },
    })
  })

  it('expands a TVBox proxy live entry', () => {
    const inner = 'http://iptv.example/list.txt'
    const encoded = Buffer.from(inner, 'utf8').toString('base64')
    expect(expandProxyLiveUrl('proxy://do=live&type=txt&ext=' + encoded)).toBe(inner)
    expect(expandProxyLiveUrl('proxy://do=live&type=txt&ext=' + encodeURIComponent(inner))).toBe(inner)
    expect(expandProxyLiveUrl('http://plain.example/a.m3u')).toBe('http://plain.example/a.m3u')
  })
})
