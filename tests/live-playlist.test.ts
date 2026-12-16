import { describe, expect, it } from 'vitest'
import {
  bundledLiveAsset, expandProxyLiveUrl, looksLikeM3u, looksLikeTxt, mergeLivePlaylists,
  parseLivePlaylist, parseLiveSourceManifest, parseM3u, parseTxt, primaryLiveUrl, splitPipeHeaders,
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

describe('built-in live source manifest', () => {
  it('parses the manifest that ships with the app', async () => {
    const { readFileSync } = await import('node:fs')
    const text = readFileSync(new URL('../resources/live-sources.json', import.meta.url), 'utf8')
    const manifest = parseLiveSourceManifest(text)
    expect(manifest.version).toBeGreaterThan(0)
    expect(manifest.sources.length).toBeGreaterThan(0)
    for (const source of manifest.sources) {
      expect(source.key).toBeTruthy()
      expect(source.name).toBeTruthy()
      expect(source.urls.length).toBeGreaterThan(0)
      // 只有「精选」可以有包内地址（离线也能出频道表），其余必须是远端 https。
      for (const url of source.urls) {
        if (bundledLiveAsset(url)) {
          expect(source.key).toBe('curated-https')
          expect(url).toBe('lumi://bundled/live/curated.m3u')
          continue
        }
        expect(url).toMatch(/^https:\/\//)
      }
    }
  })

  it('orders sources by priority and keeps every mirror', () => {
    const manifest = parseLiveSourceManifest(JSON.stringify({
      version: 3,
      sources: [
        { key: 'b', name: 'B', priority: 1, urls: ['https://b.example/1.m3u'] },
        { key: 'a', name: 'A', priority: 9, urls: ['https://a.example/1.m3u', 'https://a2.example/1.m3u'] },
      ],
    }))
    expect(manifest.sources.map(source => source.key)).toEqual(['a', 'b'])
    expect(manifest.sources[0]!.urls).toHaveLength(2)
    expect(primaryLiveUrl(manifest.sources[0]!)).toBe('https://a.example/1.m3u')
  })

  it('drops unusable entries instead of failing the manifest', () => {
    const manifest = parseLiveSourceManifest(JSON.stringify({
      version: 1,
      sources: [
        { key: '', name: '无名', urls: ['https://a.example/1.m3u'] },
        { key: 'nourl', name: '无地址', urls: [] },
        { key: 'ftp', name: '协议不对', urls: ['ftp://a.example/1'] },
        { key: 'ok', name: '可用', urls: ['https://ok.example/1.m3u', 'https://ok.example/1.m3u'] },
        { key: 'ok', name: '重复 key', urls: ['https://dup.example/1.m3u'] },
      ],
    }))
    expect(manifest.sources.map(source => source.key)).toEqual(['ok'])
    expect(manifest.sources[0]!.urls).toEqual(['https://ok.example/1.m3u'])
  })

  it('rejects a manifest with no usable source', () => {
    expect(() => parseLiveSourceManifest(JSON.stringify({ version: 1, sources: [] })))
      .toThrow(/没有可用条目/)
  })

  it('rejects a manifest without a version', () => {
    expect(() => parseLiveSourceManifest(JSON.stringify({ sources: [] })))
      .toThrow(/version/)
  })

  it('treats enabled as opt-out', () => {
    const manifest = parseLiveSourceManifest(JSON.stringify({
      version: 1,
      sources: [
        { key: 'on', name: '默认开', urls: ['https://a.example/1.m3u'] },
        { key: 'off', name: '显式关', enabled: false, urls: ['https://b.example/1.m3u'] },
      ],
    }))
    expect(manifest.sources.map(source => [source.key, source.enabled])).toEqual([['on', true], ['off', false]])
  })
})

describe('curated live playlist', () => {
  it('ships only https streams the phone can actually open', async () => {
    const { readFileSync } = await import('node:fs')
    const text = readFileSync(new URL('../resources/live/curated.m3u', import.meta.url), 'utf8')
    const parsed = parseLivePlaylist(text)
    // 手机蜂窝上 http:// + 裸 IP 那一类基本不通，这份清单只收 https。
    expect(parsed.channels.length).toBeGreaterThan(50)
    for (const channel of parsed.channels) {
      expect(channel.name).toBeTruthy()
      expect(channel.lines.length).toBeGreaterThan(0)
      for (const line of channel.lines) expect(line.url).toMatch(/^https:\/\//)
    }
    // 上游清单里的地址常带 `...m3u8$标记`，这种拼过的地址一定拉不到。
    const urls = parsed.channels.flatMap(channel => channel.lines.map(line => line.url))
    expect(new Set(urls).size).toBe(urls.length)
    for (const url of urls) expect(url).not.toMatch(/[\s$『』]/)
  })

  it('is the first source in the built-in manifest', async () => {
    const { readFileSync } = await import('node:fs')
    const manifest = parseLiveSourceManifest(readFileSync(new URL('../resources/live-sources.json', import.meta.url), 'utf8'))
    expect(manifest.sources[0]!.key).toBe('curated-https')
    expect(manifest.sources[0]!.urls.some(url => url.endsWith('/resources/live/curated.m3u'))).toBe(true)
  })
})


describe('bundled live playlist', () => {
  it('only accepts package-relative paths, never a way out of resources/', () => {
    expect(bundledLiveAsset('lumi://bundled/live/curated.m3u')).toBe('live/curated.m3u')
    expect(bundledLiveAsset('https://example.org/a.m3u')).toBeNull()
    expect(bundledLiveAsset('lumi://bundled/../../etc/passwd')).toBeNull()
    expect(bundledLiveAsset('lumi://bundled/')).toBeNull()
  })
})

