import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ proxyFetch: vi.fn() }))

vi.mock('../src/mobile/native-bridge', () => ({
  getNativeConfigSync: () => ({ token: 'tok', platform: 'android', version: '1.0.0', arch: 'arm64', origin: 'http://127.0.0.1' }),
  proxyFetch: mocks.proxyFetch,
}))

import { probeMobile } from '../src/mobile/netmeter'

const reply = (bytes: Uint8Array) => ({
  status: 206,
  url: 'https://cdn.example.com/seg.ts',
  headers: { 'content-type': 'video/mp2t' },
  bytes,
  text: '',
})

const segment = (size: number) => reply(new Uint8Array(size))
const playlist = (text: string) => reply(new TextEncoder().encode(text))

beforeEach(() => mocks.proxyFetch.mockClear())
// DEBUG-MARK

process.on('unhandledRejection', reason => {
  console.log('UNHANDLED', reason instanceof Error ? reason.stack : String(reason))
})

describe('phone network probe', () => {
  it('asks the proxy for the range with identity encoding', async () => {
    mocks.proxyFetch.mockResolvedValue(segment(32768))
    const sample = await probeMobile('https://cdn.example.com/seg.ts', { bytes: 32768 })
    expect(sample?.bytes).toBe(32768)
    expect(sample?.rttMs).toBeGreaterThanOrEqual(0)
    const [url, options] = mocks.proxyFetch.mock.calls[0]!
    expect(url).toBe('https://cdn.example.com/seg.ts')
    expect(options.headers.Range).toBe('bytes=0-32767')
    // 代理默认会解压；量速度必须拿到的是线上的字节。
    expect(options.headers['Accept-Encoding']).toBe('identity')
    expect(options.decompress).toBe('none')
    expect(options.binary).toBe(true)
  })

  it('walks into a playlist the same way the desktop does', async () => {
    mocks.proxyFetch
      .mockResolvedValueOnce(playlist('#EXTM3U\n#EXTINF:2,\nseg-9.ts\n'))
      .mockResolvedValueOnce(segment(32768))
    const sample = await probeMobile('https://cdn.example.com/index.m3u8')
    expect(mocks.proxyFetch.mock.calls[1]?.[0]).toBe('https://cdn.example.com/seg-9.ts')
    expect(sample?.bytes).toBe(32768)
  })

})

it('returns null instead of throwing when the phone has no route', async () => {
  // 代理连不上时不该把播放页带崩：读数显示「—」就够了。
  mocks.proxyFetch.mockImplementation(async () => { throw new Error('ECONNREFUSED') })
  const got = await probeMobile('https://cdn.example.com/seg.ts')
  expect(got).toBeNull()
  // 夹具在收尾时还会碰一下这个假函数；留着会抛的实现等于给自己制造一个未处理的拒绝。
  mocks.proxyFetch.mockReset()
})
