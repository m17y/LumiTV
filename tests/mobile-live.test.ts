import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  proxyFetch: vi.fn(),
  storageRead: vi.fn(async (): Promise<string | null> => null),
  storageWrite: vi.fn(async (_key: string, _value: string) => {}),
}))

vi.mock('../src/mobile/native-bridge', () => ({
  getNativeConfigSync: () => ({ token: 'tok', platform: 'android', version: '1.0.0', arch: 'arm64', origin: 'http://127.0.0.1' }),
  proxyFetch: mocks.proxyFetch,
  proxyMediaUrl: (url: string) => `http://127.0.0.1/__lumi/seg/tok?u=${encodeURIComponent(url)}`,
  proxyImageUrl: (url: string) => `http://127.0.0.1/__lumi/img?u=${encodeURIComponent(url)}`,
  storageRead: mocks.storageRead,
  storageWrite: mocks.storageWrite,
}))

import { MobileLiveService } from '../src/mobile/live'

const PLAYLIST = [
  '#EXTM3U',
  '#EXTINF:-1 group-title="央视",CCTV-1',
  'http://one.test/cctv1.m3u8',
  '#EXTINF:-1 group-title="央视",CCTV-2',
  'http://one.test/cctv2.m3u8',
].join(String.fromCharCode(10))

const STATE = JSON.stringify({
  version: 1,
  sources: [{
    id: 's1', name: '内置', url: 'http://one.test/list.m3u',
    channelCount: 2, groupCount: 1, enabled: true, builtin: true, rawText: PLAYLIST,
  }],
  activeId: 's1',
  seededVersion: 999,
  attempted: ['http://one.test/list.m3u'],
})

/**
 * A phone cannot set a Referer on a media element, so every address has to come back through the
 * shell's loopback proxy. Handing the renderer an upstream address is the failure worth guarding:
 * the page simply refuses to load it and the viewer sees a black screen.
 */
describe('live TV on the phone', () => {
  beforeEach(() => {
    mocks.storageRead.mockReset()
    mocks.storageWrite.mockReset()
    mocks.proxyFetch.mockReset()
    mocks.storageRead.mockResolvedValue(STATE)
    mocks.proxyFetch.mockResolvedValue(PLAYLIST)
  })

  it('serves the playable address through the shell proxy, never the upstream one', async () => {
    const service = new MobileLiveService()
    const catalogue = await service.catalogue()
    expect(catalogue.channels).toHaveLength(2)
    const stream = await service.stream(catalogue.channels[0]!.id, 0)
    expect(stream.url).toMatch(/^http:\/\/127\.0\.0\.1\/__lumi\/seg\//)
    expect(stream.url).not.toContain('one.test/cctv1.m3u8&public')
    expect(decodeURIComponent(stream.url)).toContain('http://one.test/cctv1.m3u8')
  })

  it('follows the requested line when the list has more than one', async () => {
    mocks.storageRead.mockResolvedValue(JSON.stringify({
      version: 1,
      sources: [{
        id: 's1', name: '内置', url: 'http://one.test/list.m3u',
        channelCount: 1, groupCount: 1, enabled: true, builtin: true,
        rawText: PLAYLIST + String.fromCharCode(10) + '#EXTINF:-1 group-title="央视",CCTV-2' + String.fromCharCode(10) + 'http://one.test/cctv2-second.m3u8',
      }],
      activeId: 's1',
      seededVersion: 999,
      attempted: ['http://one.test/list.m3u'],
    }))
    const service = new MobileLiveService()
    const catalogue = await service.catalogue()
    // 同名频道折叠成多线路，所以 CCTV-2 有两条线。
    const channel = catalogue.channels.find(entry => entry.name === 'CCTV-2')!
    expect(channel.lineCount).toBe(2)
    const first = await service.stream(channel.id, 0)
    const second = await service.stream(channel.id, 1)
    expect(decodeURIComponent(first.url)).toContain('cctv2.m3u8')
    expect(decodeURIComponent(second.url)).toContain('cctv2-second.m3u8')
  })

  it('keeps the source list across restarts', async () => {
    const service = new MobileLiveService()
    await service.setEnabled('s1', false)
    const written = mocks.storageWrite.mock.calls.at(-1)?.[1] ?? ''
    expect(JSON.parse(written).sources[0].enabled).toBe(false)
  })

  it('refuses a channel that left the source', async () => {
    const service = new MobileLiveService()
    await expect(service.stream('gone', 0)).rejects.toThrow()
  })
})

describe('the packaged live playlist', () => {
  it('fills the channel list with the network completely down', async () => {
    const { readFileSync } = await import('node:fs')
    const manifest = readFileSync(new URL('../resources/live-sources.json', import.meta.url), 'utf8')
    const curated = readFileSync(new URL('../resources/live/curated.m3u', import.meta.url), 'utf8')
    mocks.storageRead.mockResolvedValue(null)
    // 一个字节都出不去：蜂窝上就是这个样子。
    mocks.proxyFetch.mockRejectedValue(new Error('NO_NETWORK'))
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/resources/live-sources.json')) return new Response(manifest, { status: 200 })
      if (url.endsWith('/resources/live/curated.m3u')) return new Response(curated, { status: 200 })
      throw new Error('NO_NETWORK ' + url)
    }) as typeof globalThis.fetch
    try {
      const service = new MobileLiveService()
      await service.refresh()
      const catalogue = await service.catalogue()
      // 清单里的频道全在这儿，一个不少。
      expect(catalogue.channels.length).toBeGreaterThan(50)
      expect(catalogue.channels.every(channel => channel.name.length > 0)).toBe(true)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
