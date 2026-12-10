import { afterEach, expect, test, vi } from 'vitest'
import { proxyMediaUrl } from '../src/mobile/native-bridge'

afterEach(() => vi.unstubAllGlobals())

function nativeHost() {
  vi.stubGlobal('window', { __PANDA_NATIVE__: { token: 'test-token', platform: 'android', origin: 'http://127.0.0.1:9876' },
    location: { origin: 'http://127.0.0.1:9876', search: '' } })
}

test('carries source credentials and custom headers to the native media transport', () => {
  nativeHost()
  const url = new URL(proxyMediaUrl('https://media.example.org/video.mp4', 'https://source.example.org/', {
    Cookie: 'session=1', Authorization: 'Bearer source-token', Origin: 'https://source.example.org', 'X-Video-Token': 'video-token',
    'X-Panda-Token': 'private', Connection: 'close', Host: 'private',
  }))
  const headers = JSON.parse(Buffer.from(url.searchParams.get('h')!, 'base64url').toString('utf8'))
  expect(headers).toEqual({ authorization: 'Bearer source-token', cookie: 'session=1', origin: 'https://source.example.org', 'x-video-token': 'video-token' })
  expect(url.searchParams.get('public')).toBe('1')
})

test('allows issued plugin media resources at the paired host and rejects other private paths', () => {
  nativeHost()
  const base = 'http://192.168.1.5:9978'
  const path = '/api/spider/media/12345678-1234-1234-1234-123456789abc'
  const url = new URL(proxyMediaUrl(base + path, undefined, {}, base))
  expect(Buffer.from(url.searchParams.get('u')!, 'base64url').toString('utf8')).toBe(base + path)
  expect(url.searchParams.has('public')).toBe(false)
  expect(() => proxyMediaUrl(base + '/api/status', undefined, {}, base)).toThrow()
  expect(() => proxyMediaUrl('http://192.168.1.6:9978' + path, undefined, {}, base)).toThrow()
})
