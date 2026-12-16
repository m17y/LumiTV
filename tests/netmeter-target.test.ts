import { afterEach, describe, expect, it } from 'vitest'
import { netTarget, rememberNetTarget, upstreamTarget } from '../src/mobile/netmeter'

const b64 = (value: string) => Buffer.from(value, 'utf8').toString('base64url')

afterEach(() => rememberNetTarget('http://127.0.0.1:9/__lumi/playlist/t/1.m3u8', undefined))

describe('proxy addresses', () => {
  it('unwraps the real address the proxy hides in u=', () => {
    const real = 'https://cdn.example.com/ep1/seg-1.ts?token=abc'
    expect(upstreamTarget(`http://127.0.0.1:41234/__lumi/seg/tok?u=${encodeURIComponent(b64(real))}&r=x`)).toBe(real)
  })

  it('leaves a real address alone', () => {
    expect(upstreamTarget('https://cdn.example.com/ep1.m3u8')).toBeUndefined()
  })

  it('ignores a u= that does not decode to a route', () => {
    expect(upstreamTarget('http://localhost:9/__lumi/seg/tok?u=' + encodeURIComponent(b64('file:///etc/passwd')))).toBeUndefined()
    expect(upstreamTarget('http://localhost:9/__lumi/seg/tok')).toBeUndefined()
  })

  it('remembers the upstream behind a registered playlist', () => {
    // 原生播放只拿到注册后的列表地址，原地址由播放服务记着。
    const local = 'http://127.0.0.1:41234/__lumi/playlist/tok/7.m3u8'
    rememberNetTarget(local, 'https://cdn.example.com/master.m3u8')
    expect(upstreamTarget(local)).toBeUndefined()
    expect(netTarget(local)).toBe('https://cdn.example.com/master.m3u8')
  })
})
