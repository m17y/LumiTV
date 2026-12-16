import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  proxyFetch: vi.fn(),
  proxyImageUrl: vi.fn((url: string) => 'lumi-img://' + encodeURIComponent(url)),
}))

vi.mock('../src/mobile/native-bridge', () => ({
  proxyFetch: mocks.proxyFetch,
  proxyImageUrl: mocks.proxyImageUrl,
}))

const { mobileShortChannel } = await import('../src/mobile/short')

const CATALOGUE = { class: [{ type_id: 38, type_name: '短剧' }, { type_id: 43, type_name: '古装仙侠' }, { type_id: 1, type_name: '电影' }] }
const listing = (type: string) => type === '38'
  ? { pagecount: 0, list: [] }
  : { pagecount: 2, list: [{ vod_id: '9', vod_name: '古装短剧', type_name: '古装仙侠', vod_pic: 'https://pic.example.com/a.jpg', vod_play_url: '第1集$https://v.example.com/1.m3u8' }] }

describe('phone short channel', () => {
  it('asks through the local proxy and falls through an empty category', async () => {
    mocks.proxyFetch.mockReset()
    mocks.proxyFetch.mockImplementation(async (url: string) => {
      const params = new URL(url).searchParams
      const body = params.get('ac') === 'list' ? CATALOGUE : listing(params.get('t') ?? '0')
      return { status: 200, url, headers: {}, bytes: new Uint8Array(), text: JSON.stringify(body) }
    })

    const channel = mobileShortChannel(async () => [{ key: 'demo', name: '演示源', api: 'https://demo.example.com/api.php/provide/vod/', priority: 50 }])
    const page = await channel.channel({ sort: 'hot' }, undefined)

    expect(page.items.length).toBe(1)
    expect(page.items[0]!.id).toBe('sd-demo-9')
    expect(page.items[0]!.poster).toBe('lumi-img://' + encodeURIComponent('https://pic.example.com/a.jpg'))
    // 手机不能直连片源，全部请求都得走本机代理
    expect(mocks.proxyFetch.mock.calls.every(call => String((call[0] as string)).startsWith('https://demo.example.com'))).toBe(true)
  })

  it('reports a failed source as having nothing, not as an empty channel', async () => {
    mocks.proxyFetch.mockReset()
    mocks.proxyFetch.mockRejectedValue(new Error('ETIMEDOUT'))
    const channel = mobileShortChannel(async () => [{ key: 'demo', name: '演示源', api: 'https://demo.example.com/api.php/provide/vod/', priority: 50 }])
    await expect(channel.filters()).resolves.toEqual({ genres: [], regions: [], years: [] })
  })
})
