import { describe, expect, it } from 'vitest'
import { channelKey, liveFormatOf } from '../src/shared/live'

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


describe('channelKey', () => {
  it('sees the same station through different spellings', () => {
    expect(channelKey('CCTV-1')).toBe(channelKey('CCTV1'))
    expect(channelKey('CCTV-1 高清')).toBe(channelKey('cctv1'))
    expect(channelKey('湖南卫视')).toBe(channelKey(' 湖南卫视 '))
    expect(channelKey('CCTV-5+')).toBe(channelKey('CCTV5+'))
  })

  it('keeps stations apart when they really are different', () => {
    // CCTV5+ 和 CCTV5 是两个台，加号不能被当成标点抹掉。
    expect(channelKey('CCTV5+')).not.toBe(channelKey('CCTV5'))
    expect(channelKey('CCTV-1')).not.toBe(channelKey('CCTV-2'))
  })

  it('drops the quality suffix that only some lists carry', () => {
    expect(channelKey('北京卫视高清')).toBe(channelKey('北京卫视'))
    expect(channelKey('浙江卫视 4K')).toBe(channelKey('浙江卫视'))
  })
})
