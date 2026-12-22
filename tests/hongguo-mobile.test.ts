import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { extra } from '../src/copy.extra'
import { parseSetCookies } from '../src/mobile/hongguo-transport'

const host = vi.hoisted(() => ({
  origin: 'http://127.0.0.1:8901',
  token: 'test-token',
  proxyFetch: vi.fn(),
  storage: new Map<string, string>(),
}))

vi.mock('../src/mobile/native-bridge', () => ({
  getNativeConfigSync: () => ({ token: host.token, platform: 'android', version: '1.2.16', arch: 'arm64', origin: host.origin }),
  proxyFetch: host.proxyFetch,
  storageRead: async (key: string) => host.storage.get(key) ?? null,
  storageWrite: async (key: string, value: string) => { host.storage.set(key, value) },
}))

import { MobileHongguoExperimental } from '../src/mobile/hongguo-experimental'

const seriesId = '7716027118269778969'

function pageClient(overrides: Record<string, unknown> = {}) {
  return {
    listEpisodes: vi.fn(async () => ({
      items: [
        { id: 'e3', number: 3, playable: true, title: '第三集' },
        { id: 'e1', number: 1, playable: true },
        { id: 'e1b', number: 1, playable: true },
        { id: 'e2', number: 2, playable: false },
      ],
      has_more: false,
    })),
    resolvePlayback: vi.fn(async () => ({
      playback: {
        duration_seconds: 120,
        protected: false,
        streams: [
          { url: 'https://cdn.example.test/v720.mp4', height: 720, definition: '720p' },
          { url: 'https://cdn.example.test/v1080.mp4', height: 1080, definition: '1080p' },
        ],
      },
    })),
    ...overrides,
  }
}

describe('手机端红果实验', () => {
  beforeEach(() => {
    host.proxyFetch.mockReset()
    host.storage.clear()
    host.proxyFetch.mockResolvedValue({
      status: 200, url: 'https://cdn.example.test/v720.mp4', headers: {}, text: '',
      bytes: new Uint8Array([1, 2, 3, 4]),
    })
  })

  afterEach(() => { vi.unstubAllGlobals() })

  it('把两条拼接格式的 Set-Cookie 拆回 name → value（iOS 逗号 / Android 分号）', () => {
    expect(parseSetCookies(undefined)).toEqual({})
    expect(parseSetCookies('sid=abc; Path=/; HttpOnly; Max-Age=3600; sessionid=def; Path=/; Secure'))
      .toEqual({ sid: 'abc', sessionid: 'def' })
    expect(parseSetCookies('sid=abc; Path=/; Expires=Wed, 21 Oct 2015 07:28:00 GMT, cookie2=xyz; Path=/; HttpOnly'))
      .toEqual({ sid: 'abc', cookie2: 'xyz' })
  })

  it('分集按集号排序去重，并一直翻到没有下一页', async () => {
    const listEpisodes = vi.fn()
      .mockResolvedValueOnce({ items: [{ id: 'b', number: 2, playable: true }], has_more: true, cursor: 'c1' })
      .mockResolvedValueOnce({ items: [{ id: 'a', number: 1, playable: true }, { id: 'b2', number: 2, playable: true }], has_more: true, cursor: 'c1' })
    const experimental = new MobileHongguoExperimental({
      quality: async () => '1080P',
      enabled: async () => true,
      createClient: async () => ({ listEpisodes, resolvePlayback: vi.fn() } as never),
    })
    const list = await experimental.episodes(seriesId)
    expect(list.map(item => item.number)).toEqual([1, 2])
    expect(list[1]).toEqual({ number: 2, id: 'b', playable: true })
    expect(listEpisodes).toHaveBeenCalledTimes(2)
    expect(listEpisodes.mock.calls[1]![1]).toEqual({ cursor: 'c1' })
  })

  it('实验开关没开就不去请求分集', async () => {
    const client = pageClient()
    const experimental = new MobileHongguoExperimental({
      quality: async () => '1080P', enabled: async () => false, createClient: async () => client as never,
    })
    await expect(experimental.episodes(seriesId)).rejects.toThrow(extra.hongguoExperimentalOff)
    expect(client.listEpisodes).not.toHaveBeenCalled()
  })

  it('播一集：按设置选 720p 取流，分块传进壳，再拿回本地地址', async () => {
    const client = pageClient()
    const calls: { url: string; method?: string; offset: number; chunk: number; total: number }[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'HEAD') return new Response(null, { status: 404 })
      if (url.includes('/__lumi/hongguo/upload/')) {
        const query = new URL(url).searchParams
        const body = init?.body as Uint8Array
        calls.push({
          url, method: init?.method, offset: Number(query.get('offset')), chunk: body.byteLength, total: Number(query.get('total')),
        })
        return new Response(JSON.stringify({ done: true }), { status: 200 })
      }
      return new Response('', { status: 404 })
    }))

    const experimental = new MobileHongguoExperimental({
      quality: async () => '720P', enabled: async () => true, createClient: async () => client as never,
    })
    const played = await experimental.play(seriesId, 1)
    expect(host.proxyFetch).toHaveBeenCalledWith('https://cdn.example.test/v720.mp4', expect.objectContaining({ timeoutMs: 45000 }))
    expect(played.duration).toBe(120)
    expect(played.definition).toBe('720p')
    expect(played.url).toMatch(new RegExp('^http://127\\.0\\.0\\.1:8901/__lumi/hongguo/test-token/[0-9a-f]{40}\\.mp4$'))
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ offset: 0, chunk: 4, total: 4 })
  })

  it('超过一块的 MP4 按 4MB 分块上传', async () => {
    const bytes = new Uint8Array(4 * 1024 * 1024 + 1)
    bytes.fill(9)
    host.proxyFetch.mockResolvedValue({ status: 200, url: '', headers: {}, text: '', bytes })
    const uploads: { offset: number; chunk: number }[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'HEAD') return new Response(null, { status: 404 })
      if (url.includes('/__lumi/hongguo/upload/')) {
        const query = new URL(url).searchParams
        uploads.push({ offset: Number(query.get('offset')), chunk: (init?.body as Uint8Array).byteLength })
        return new Response('{"done":true}', { status: 200 })
      }
      return new Response('', { status: 404 })
    }))
    const experimental = new MobileHongguoExperimental({
      quality: async () => '720P', enabled: async () => true, createClient: async () => pageClient() as never,
    })
    await experimental.play(seriesId, 1)
    expect(uploads).toEqual([{ offset: 0, chunk: 4 * 1024 * 1024 }, { offset: 4 * 1024 * 1024, chunk: 1 }])
  })

  it('壳里已经有这一集就直接返回本地地址，不再下载', async () => {
    const client = pageClient()
    const fetchStub = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'HEAD') return new Response(null, { status: 200 })
      return new Response('', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchStub)
    const experimental = new MobileHongguoExperimental({
      quality: async () => '720P', enabled: async () => true, createClient: async () => client as never,
    })
    const first = await experimental.play(seriesId, 1)
    expect(first.url).toContain('/__lumi/hongguo/test-token/')
    expect(host.proxyFetch).not.toHaveBeenCalled()
    const second = await experimental.play(seriesId, 1)
    expect(second.url).toBe(first.url)
    expect(fetchStub).toHaveBeenCalledTimes(2)
  })

  it('被禁播的那一集不去取流', async () => {
    const client = pageClient()
    const experimental = new MobileHongguoExperimental({
      quality: async () => '720P', enabled: async () => true, createClient: async () => client as never,
    })
    await expect(experimental.play(seriesId, 2)).rejects.toThrow(extra.hongguoEpisodeBlocked)
    expect(client.resolvePlayback).not.toHaveBeenCalled()
  })
})
