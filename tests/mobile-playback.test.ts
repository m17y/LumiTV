import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MediaItem } from '../src/contract/types'
import { SOURCE_RULES_URL } from '../src/shared/source-rules'

// 清单的四个镜像是同时要的，任何一个都算"拿到了清单"；测试里的假网络要认全部四个。
const isRulesMirror = (url: string) => url.endsWith('/resources/play-sources.json')
import { CustomRoutes } from '../src/shared/custom-routes'

const mocks = vi.hoisted(() => ({
  proxyFetch: vi.fn(),
  registerPlaylist: vi.fn(async (content: string) => `http://127.0.0.1/pl/${content.length}.m3u8`),
  storageRead: vi.fn(async () => null),
  storageWrite: vi.fn(async () => {}),
}))

vi.mock('../src/mobile/native-bridge', () => ({
  getNativeConfigSync: () => ({ token: 'tok', platform: 'android', version: '1.0.0', arch: 'arm64', origin: 'http://127.0.0.1' }),
  proxyFetch: mocks.proxyFetch,
  proxyMediaUrl: (url: string) => `http://127.0.0.1/media?u=${encodeURIComponent(url)}`,
  registerPlaylist: mocks.registerPlaylist,
  storageRead: mocks.storageRead,
  storageWrite: mocks.storageWrite,
}))

import { MobilePlaybackService } from '../src/mobile/playback'

const rulesManifest = JSON.stringify({
  version: 8,
  verifiedAt: '2026-12-09',
  maxDropRatio: 0.15,
  foreignBlockMaxSeconds: 60,
  sources: [
    { key: 'mixed', name: 'Mixed', api: 'https://mixed.example.org/api.php/provide/vod/', enabled: true, priority: 1, adPaths: [], fingerprints: [] },
    { key: 'num', name: 'Numbered', api: 'https://num.example.org/api.php/provide/vod/', enabled: true, priority: 2, adPaths: [], fingerprints: [] },
  ],
})

const show: MediaItem = {
  id: 'db-999',
  type: 'tv',
  title: '测试剧集',
  year: 2025,
  score: 8.5,
  poster: null,
  backdrop: null,
  episodes: 2,
  genres: ['剧情'],
}

function makeService(aliases: string[] = []) {
  const douban = {
    subject: vi.fn(async () => show),
    getMetadata: vi.fn(() => ({ aliases })),
  }
  const signal = new AbortController().signal
  const routes = {
    pool: vi.fn(async () => ({
      builtInEnabled: true,
      sources: [],
      signal,
    })),
  } as unknown as CustomRoutes
  return new MobilePlaybackService(douban as never, routes)
}

function vodResponse(url: string, entries: string[]) {
  return { status: 200, url, headers: {}, text: JSON.stringify({ list: entries.length ? [{
    vod_id: 1, vod_name: show.title, vod_year: '2025', vod_play_from: 'main', vod_play_url: entries.join('#'),
  }] : [] }) }
}

describe('MobilePlaybackService regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([0, 4_000])('plays an Android JAR HLS capability with a %i ms proxy response through the production mobile paths', async proxyDelay => {
    const origin = 'http://127.0.0.1:9876'
    const manifestPath = '/__lumi/spider/media/12345678-1234-1234-1234-123456789abc'
    const segmentPath = '/__lumi/spider/media/22345678-1234-1234-1234-123456789abc'
    const spiders = { run: vi.fn(async (_source, call) => {
      const row = { vod_id: 'opaque-id', vod_name: show.title, vod_year: show.year, type_name: '电视剧' }
      return { url: new URL(origin), nativeMedia: call.action === 'player', text: JSON.stringify(call.action === 'player'
        ? { url: manifestPath, type: 'hls', parse: 0, header: { Cookie: 'session=1' } }
        : { list: [{ ...row, ...(call.action === 'detail' ? { vod_play_from: '原画', vod_play_url: '第1集$opaque-play-1#第2集$opaque-play-2' } : {}) }] }) }
    }) }
    const routes = new CustomRoutes({ read: () => null, write: () => {} }, async () => { throw Error('Unexpected CMS HTTP') }, spiders)
    const { routes: [route] } = await routes.add('JAR', JSON.stringify({ spider: 'https://box.example.org/plugin.jar', sites: [{ key: 'jar', type: 3, api: 'csp_Example' }] }))
    await routes.setEnabled(route!.id, true)
    await routes.setEnabled(null, false)
    mocks.proxyFetch.mockImplementation(async (url: string, options) => {
      if (url === origin + manifestPath) {
        expect(options.publicOnly).toBe(false)
        expect(options.headers.cookie).toBe('session=1')
        if (proxyDelay) await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, proxyDelay)
          options.signal.addEventListener('abort', () => { clearTimeout(timer); reject(options.signal.reason) }, { once: true })
        })
        return { status: 200, url, text: '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\n' + segmentPath + '\n#EXT-X-ENDLIST' }
      }
      if (isRulesMirror(url)) return { status: 200, url, text: rulesManifest }
      throw Error('Unexpected media request')
    })
    vi.stubGlobal('fetch', async () => new Response(new Uint8Array(188).fill(0x47)))
    try {
      const douban = { subject: async () => show, getMetadata: () => ({ aliases: [] }) }
      const service = new MobilePlaybackService(douban as never, routes)
      const playback = await service.playback(show.id, 1)
      expect(playback.format).toBe('hls')
      expect(mocks.registerPlaylist.mock.calls.some(([text]) => text.includes(encodeURIComponent(origin + segmentPath)))).toBe(true)
      expect(spiders.run.mock.calls.map(([, call]) => call.action)).toContain('player')
    } finally { vi.unstubAllGlobals() }
  }, 10_000)

  it('waits for verified TVBox metadata and keeps longer cloud file catalogues from replacing it', async () => {
    const spiders = { run: vi.fn(async (source, call) => {
      const verified = source.name === 'Verified'
      if (verified) await new Promise(resolve => setTimeout(resolve, 50))
      const count = verified ? 30 : 52
      return { url: new URL('http://127.0.0.1:9978'), text: JSON.stringify({ list: [{
        vod_id: source.name, vod_name: show.title, vod_year: 2025, ...(verified ? { type_name: '电视剧' } : {}),
        vod_play_from: 'main', vod_play_url: Array.from({ length: count }, (_, index) =>
          `${verified ? '第' + (index + 1) + '集' : 'cloud file ' + index}$token-${index}`).join('#'),
      }] }) }
    }) }
    const routes = new CustomRoutes({ read: () => null, write: () => {} }, async () => { throw Error('Unexpected CMS HTTP') }, spiders)
    const { routes: [route] } = await routes.add('JAR', JSON.stringify({ spider: 'https://box.example.org/plugin.jar', sites: [
      { key: 'cloud', name: 'Cloud', type: 3, api: 'csp_Cloud' }, { key: 'verified', name: 'Verified', type: 3, api: 'csp_Verified' },
    ] }))
    await routes.setEnabled(route!.id, true)
    await routes.setEnabled(null, false)
    const douban = { subject: async () => show, getMetadata: () => ({ aliases: [] }) }
    const service = new MobilePlaybackService(douban as never, routes)
    expect(await service.availability(show.id)).toEqual({ episodes: 30 })
    expect((await service.sources(show.id, 1)).list.some(source => source.name === 'Verified')).toBe(true)
  })

  it('exposes the complete named catalogue alongside a short numbered line', async () => {
    mocks.proxyFetch.mockImplementation(async (url: string) => {
      if (isRulesMirror(url)) return { status: 200, url, text: rulesManifest }
      const titles = url.includes('mixed.example') ? ['开场', '转折', '终章'] : ['第1集']
      return vodResponse(url, titles.map((title, i) => `${title}$https://media.example.org/${i + 1}.mp4`))
    })
    const service = makeService()
    const list = await service.availability(show.id)
    expect(list.episodeTitles).toEqual(['开场', '转折', '终章'])
    expect(list.episodeKeys).toHaveLength(3)
    expect((await service.sources(show.id, 3, list.episodeKeys![2])).list.map(entry => entry.key)).toEqual(['mixed'])
    expect((await service.playbackFrom(show.id, 3, 'mixed')).url).toContain('3.mp4')
  })

  it('sends first queries to later catalogues before retrying aliases on the first six', async () => {
    const config = JSON.parse(rulesManifest)
    config.sources = Array.from({ length: 7 }, (_, i) => ({ ...config.sources[0], key: `s${i}`, priority: i,
      api: `https://s${i}.example.org/vod` }))
    const queries: string[] = []
    mocks.proxyFetch.mockImplementation(async (url: string) => {
      if (isRulesMirror(url)) return { status: 200, url, text: JSON.stringify(config) }
      const api = new URL(url)
      queries.push(api.searchParams.get('wd')!)
      return vodResponse(url, api.hostname === 's6.example.org' ? ['第1集$https://media.example.org/1.mp4'] : [])
    })
    const result = await makeService(['别名']).sources(show.id, 1)
    expect(queries.slice(0, 7)).toEqual(Array(7).fill(show.title))
    expect(queries.slice(7)).toEqual(Array(6).fill('别名'))
    expect(result.list.map(entry => entry.key)).toEqual(['s6'])
  })

  it('does not re-ask an unreachable catalogue with a shorter title', async () => {
    const config = JSON.parse(rulesManifest)
    config.sources = [
      { ...config.sources[0], key: 'dead', name: 'Dead', priority: 0, api: 'https://dead.example.org/api.php/provide/vod/' },
      { ...config.sources[0], key: 'empty', name: 'Empty', priority: 1, api: 'https://empty.example.org/api.php/provide/vod/' },
    ]
    const asked: string[] = []
    mocks.proxyFetch.mockImplementation(async (url: string) => {
      if (isRulesMirror(url)) return { status: 200, url, text: JSON.stringify(config) }
      const api = new URL(url)
      asked.push(`${api.hostname}|${api.searchParams.get('wd')}`)
      // 连不上的源：这次压根没给出答复。
      if (api.hostname === 'dead.example.org') throw new Error('timeout')
      return vodResponse(url, [])
    })
    await makeService(['别名']).sources(show.id, 1)
    // 连不上的源换个更短的片名照样连不上，问一次就够了。
    expect(asked.filter(entry => entry.startsWith('dead.example.org'))).toEqual([`dead.example.org|${show.title}`])
    // 答了但没搜到的源值得换个片名再问一次。
    expect(asked.filter(entry => entry.startsWith('empty.example.org'))).toHaveLength(2)
  })

  it('gives later imported catalogues their own timeout after waiting for a search worker', async () => {
    vi.useFakeTimers()
    const routes = new CustomRoutes({ read: () => null, write: () => {} }, async () => { throw Error('Unexpected import request') })
    const { routes: [route] } = await routes.add('large route', JSON.stringify({ sites: Array.from({ length: 13 }, (_, i) => ({
      key: `s${i}`, type: 4, api: `https://s${i}.example.org/api`,
    })) }))
    await routes.setEnabled(route!.id, true)
    await routes.setEnabled(null, false)
    const started: string[] = []
    mocks.proxyFetch.mockImplementation(async (url: string, options) => {
      started.push(new URL(url).hostname)
      await new Promise(resolve => setTimeout(resolve, 6000))
      options.signal.throwIfAborted()
      return vodResponse(url, url.includes('s12.') ? ['第1集$https://media.example.org/1.mp4'] : [])
    })
    try {
      const douban = { subject: async () => show, getMetadata: () => ({ aliases: [] }) }
      const result = new MobilePlaybackService(douban as never, routes).sources(show.id, 1)
      const assertion = expect(result).resolves.toMatchObject({ list: [{ name: 's12' }] })
      await vi.advanceTimersByTimeAsync(18100)
      await assertion
      expect(started).toHaveLength(13)
    } finally { vi.useRealTimers() }
  })

  it('finds a work that its catalogue only lists on a later result page', async () => {
    const pages: string[] = []
    mocks.proxyFetch.mockImplementation(async (url: string) => {
      if (isRulesMirror(url)) return { status: 200, url, text: rulesManifest }
      const api = new URL(url)
      pages.push(api.searchParams.get('pg')!)
      expect(api.searchParams.get('ac')).toBe('videolist')
      // 第一页只有同名的衍生剧，目标剧集在第二页——只查第一页会报「未找到可用片源」。
      if (api.searchParams.get('pg') !== '2') {
        return { status: 200, url, headers: {}, text: JSON.stringify({ pagecount: 3, list: [] }) }
      }
      return { status: 200, url, headers: {}, text: JSON.stringify({ pagecount: 3, list: [{
        vod_id: 7, vod_name: show.title, vod_year: '2025', vod_play_from: 'main',
        vod_play_url: '第1集$https://media.example.org/late.mp4#第2集$https://media.example.org/late2.mp4',
      }] }) }
    })
    const service = makeService()
    expect((await service.availability(show.id)).episodes).toBe(2)
    expect(pages).toContain('2')
    expect((await service.playbackFrom(show.id, 1, 'mixed')).url).toContain('late.mp4')
  })

  it('retains an accepted source after the catalogue expires and is rebuilt', async () => {
    const config = JSON.parse(rulesManifest)
    config.sources[1].priority = 95
    mocks.proxyFetch.mockImplementation(async (url: string) => {
      if (isRulesMirror(url)) return { status: 200, url, text: JSON.stringify(config) }
      return vodResponse(url, [`第1集$https://${new URL(url).host}/film.mp4`])
    })
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const service = makeService()
      expect((await service.playbackFrom(show.id, 1, 'num')).sourceKey).toBe('num')
      clock.mockReturnValue(now + 301_000)
      const sources = await service.sources(show.id, 1)
      expect(sources.list[0].key).toBe('mixed')
      expect(sources.current).toBe('num')
    } finally { clock.mockRestore() }
  })

  it.each(['full', 'short', 'wrong offset'] as const)('validates the HLS range in a %s response', async mode => {
    mocks.proxyFetch.mockImplementation(async (url: string) => {
      if (isRulesMirror(url)) return { status: 200, url, text: rulesManifest }
      if (url.endsWith('.m3u8')) return { status: 200, url, text: '#EXTM3U\n#EXTINF:6,\n#EXT-X-BYTERANGE:188@32\nfile.ts\n#EXT-X-ENDLIST' }
      return vodResponse(url, url.includes('mixed.example') ? ['第1集$https://media.example.org/list.m3u8'] : [])
    })
    const full = new Uint8Array(256).fill(0x47)
    full.set(new TextEncoder().encode('<html>prefix</html>'))
    vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
      if (url.startsWith('./resources/')) return new Response(null, { status: 404 })
      expect(new Headers(options?.headers).get('Range')).toBe('bytes=32-219')
      if (mode === 'wrong offset') return new Response(full.slice(32, 220), { status: 206, headers: { 'Content-Range': 'bytes 0-187/256' } })
      return new Response(mode === 'short' ? full.slice(0, 48) : full)
    })
    try {
      const result = makeService().playback(show.id, 1)
      if (mode === 'full') await expect(result).resolves.toMatchObject({ sourceKey: 'mixed', format: 'hls' })
      else await expect(result).rejects.toThrow()
    } finally { vi.unstubAllGlobals() }
  })

  it('preserves episodeKeys for named items in mixed lists while aligning explicit episode numbers', async () => {
    mocks.proxyFetch.mockImplementation(async (url: string) => {
      if (isRulesMirror(url)) return { status: 200, url, text: rulesManifest, headers: {} }
      if (url.startsWith('https://mixed.example.org/')) {
        return {
          status: 200,
          url,
          headers: {},
          text: JSON.stringify({
            list: [{
              vod_id: 1,
              vod_name: '测试剧集',
              vod_year: '2025',
              vod_play_from: 'm3u8',
              vod_play_url: '第1集$https://media.example.org/mixed-1.m3u8#大结局$https://media.example.org/mixed-finale.m3u8',
            }],
          }),
        }
      }
      if (url.startsWith('https://num.example.org/')) {
        return {
          status: 200,
          url,
          headers: {},
          text: JSON.stringify({
            list: [{
              vod_id: 2,
              vod_name: '测试剧集',
              vod_year: '2025',
              vod_play_from: 'm3u8',
              vod_play_url: 'EP01$https://media.example.org/num-1.m3u8#特别篇$https://media.example.org/num-special.m3u8',
            }],
          }),
        }
      }
      throw new Error('Unexpected URL: ' + url)
    })

    const service = makeService()
    const available = await service.availability('db-999')
    expect(available.episodes).toBe(2)
    expect(available.episodeKeys).toHaveLength(2)

    const ep1Sources = await service.sources('db-999', 1, available.episodeKeys![0])
    expect(ep1Sources.list.map(s => s.key)).toEqual(['mixed', 'num'])

    const finaleSources = await service.sources('db-999', 2, available.episodeKeys![1])
    expect(finaleSources.list.map(s => s.key)).toEqual(['mixed'])
  })

  it('publishes the main HLS stream when an optional subtitle rendition times out during manual switch', async () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="中文",URI="subs.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080,SUBTITLES="subs"',
      'video.m3u8',
    ].join('\n')
    const video = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:6',
      '#EXTINF:6,',
      'seg1.ts',
      '#EXT-X-ENDLIST',
    ].join('\n')

    mocks.proxyFetch.mockImplementation(async (url: string, opts?: { signal?: AbortSignal }) => {
      if (isRulesMirror(url)) return { status: 200, url, text: rulesManifest, headers: {} }
      if (url.startsWith('https://mixed.example.org/')) {
        return {
          status: 200,
          url,
          headers: {},
          text: JSON.stringify({
            list: [{
              vod_id: 1,
              vod_name: '测试剧集',
              vod_year: '2025',
              vod_play_from: 'm3u8',
              vod_play_url: '第1集$https://media.example.org/master.m3u8',
            }],
          }),
        }
      }
      if (url.startsWith('https://num.example.org/')) {
        return { status: 200, url, headers: {}, text: JSON.stringify({ list: [] }) }
      }
      if (url === 'https://media.example.org/master.m3u8') return { status: 200, url, text: master, headers: {} }
      if (url === 'https://media.example.org/video.m3u8') return { status: 200, url, text: video, headers: {} }
      if (url === 'https://media.example.org/subs.m3u8') {
        return await new Promise((_, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      throw new Error('Unexpected URL: ' + url)
    })

    const service = makeService()
    const playback = await service.playbackFrom('db-999', 1, 'mixed', '1080P')
    expect(playback.format).toBe('hls')
    expect(playback.sourceKey).toBe('mixed')
    expect(mocks.registerPlaylist).toHaveBeenCalled()
  })
})
