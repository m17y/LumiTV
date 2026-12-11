import { describe, expect, it } from 'vitest'
import { liveFormatOf } from '../src/shared/live'

describe('liveFormatOf', () => {
  it('treats an m3u8 address as HLS, with or without a query string', () => {
    expect(liveFormatOf('https://example.org/live/index.m3u8')).toBe('hls')
    expect(liveFormatOf('https://example.org/live/index.m3u8?token=abc&t=1')).toBe('hls')
    expect(liveFormatOf('https://example.org/hls/cctv1')).toBe('hls')
  })

  it('leaves direct media to the video element', () => {
    expect(liveFormatOf('https://example.org/live/one.mp4')).toBe('mp4')
    expect(liveFormatOf('http://example.org:8080/a/b.flv?x=1')).toBe('mp4')
  })

  it('does not mistake a query string for the extension', () => {
    // 关键点：?file=index.m3u8 说的是别的参数，这个地址本身仍是直链。
    expect(liveFormatOf('https://example.org/player?file=index.m3u8')).toBe('mp4')
  })

  it('answers for values that are not URLs at all', () => {
    expect(liveFormatOf('index.m3u8')).toBe('hls')
    expect(liveFormatOf('')).toBe('mp4')
  })
})
