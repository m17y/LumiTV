import { describe, expect, it } from 'vitest'
import { NET_SPEED_MIN_BYTES, nextPlaylistEntry, sampleNetwork, type NetFetch, type NetResponse } from '../src/shared/netmeter'

const answer = (over: Partial<NetResponse> = {}): NetResponse => ({ status: 206, rttMs: 20, ms: 120, bytes: 4, ...over })

describe('network sampling', () => {
  it('takes the first byte time as latency and the body as speed', async () => {
    const seen: string[] = []
    const fetch: NetFetch = async (url, range) => {
      seen.push(`${url} ${range}`)
      return answer({ bytes: 65536, rttMs: 30, ms: 330 })
    }
    const sample = await sampleNetwork('https://cdn.example.com/ep1.ts', fetch, { bytes: 65536 })
    expect(sample.rttMs).toBe(30)
    expect(sample.bytes).toBe(65536)
    // 30 ms 首字节、300 ms 下完 64 KB → 约 218 KB/s
    expect(sample.bytesPerSecond).toBe(218453)
    expect(seen[0]).toBe('https://cdn.example.com/ep1.ts bytes=0-65535')
  })

  it('walks into a playlist to reach the media segment behind it', async () => {
    const asked: string[] = []
    const fetch: NetFetch = async url => {
      asked.push(url)
      if (url.endsWith('.m3u8')) return answer({ bytes: 180, ms: 40, rttMs: 40, text: '#EXTM3U\n#EXT-X-VERSION:3\nhttps://cdn.example.com/seg-1.ts\n' })
      return answer({ bytes: 40000, rttMs: 25, ms: 225 })
    }
    const sample = await sampleNetwork('https://cdn.example.com/master.m3u8', fetch, { bytes: 65536 })
    expect(asked).toEqual(['https://cdn.example.com/master.m3u8', 'https://cdn.example.com/seg-1.ts'])
    expect(sample.bytes).toBe(40000)
    // 延迟仍然取第一跳：播放列表就在同一台 CDN 上。
    expect(sample.rttMs).toBe(40)
    expect(sample.bytesPerSecond).toBe(200000)
  })

  it('walks through a master playlist to its variant, then to the segment', async () => {
    const asked: string[] = []
    const fetch: NetFetch = async url => {
      asked.push(url)
      if (url.endsWith('master.m3u8')) return answer({ bytes: 90, text: '#EXTM3U\nvariant/720p.m3u8\n' })
      if (url.endsWith('720p.m3u8')) return answer({ bytes: 90, text: '#EXTM3U\nseg-7.ts\n' })
      return answer({ bytes: 32768, rttMs: 20, ms: 120 })
    }
    await sampleNetwork('https://cdn.example.com/master.m3u8', fetch)
    expect(asked).toEqual([
      'https://cdn.example.com/master.m3u8',
      'https://cdn.example.com/variant/720p.m3u8',
      'https://cdn.example.com/variant/seg-7.ts',
    ])
  })

  it('reports no speed when the sample is too small to mean anything', async () => {
    // 只有几百字节的取样算出来的是计时器抖动，不是带宽。
    const fetch: NetFetch = async () => answer({ bytes: NET_SPEED_MIN_BYTES - 1, rttMs: 15, ms: 16 })
    const sample = await sampleNetwork('https://cdn.example.com/x', fetch)
    expect(sample.bytesPerSecond).toBeUndefined()
    expect(sample.rttMs).toBe(15)
  })

  it('reports a lower bound when the line is faster than the clock can time', async () => {
    // 32 KB 在一毫秒里就到手了：真实带宽只会更高，所以报「≥」。
    const fetch: NetFetch = async () => answer({ bytes: 32768, rttMs: 12, ms: 13 })
    const sample = await sampleNetwork('https://cdn.example.com/x', fetch)
    expect(sample.speedFloor).toBe(true)
    expect(sample.bytesPerSecond).toBe(32768000)
  })

  it('surfaces a failing route instead of a fake zero', async () => {
    const fetch: NetFetch = async () => { throw new Error('ECONNRESET') }
    await expect(sampleNetwork('https://cdn.example.com/x', fetch)).rejects.toThrow('ECONNRESET')
  })
})

describe('playlist entries', () => {
  it('skips comments and resolves relative addresses', () => {
    const text = '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:9.9,\nsegments/0001.ts\n'
    expect(nextPlaylistEntry(text, 'https://cdn.example.com/a/b/index.m3u8')).toBe('https://cdn.example.com/a/b/segments/0001.ts')
  })

  it('refuses addresses that are not http', () => {
    expect(nextPlaylistEntry('#EXTM3U\nfile:///etc/passwd\n', 'https://cdn.example.com/x.m3u8')).toBeUndefined()
  })
})
