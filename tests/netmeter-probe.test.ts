import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { probeNetwork } from '../src/main/health/netmeter'

let server: Server | undefined

const serve = async (handler: Parameters<typeof createServer>[1]) => {
  server = createServer(handler)
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  const address = server!.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return `http://127.0.0.1:${address.port}`
}

afterEach(async () => {
  const current = server
  server = undefined
  if (current) await new Promise<void>(resolve => current.close(() => resolve()))
})

describe('main-process network probe', () => {
  it('reads only the asked range and reports first-byte time', async () => {
    const body = Buffer.alloc(200_000, 7)
    const origin = await serve((req, res) => {
      if (req.headers.range === 'bytes=0-999') {
        res.writeHead(206, { 'content-type': 'video/mp2t', 'content-range': 'bytes 0-999/200000' })
        res.end(body.subarray(0, 1000))
        return
      }
      res.writeHead(200, { 'content-type': 'video/mp2t' })
      res.end(body)
    })

    const sample = await probeNetwork(`${origin}/segment.ts`, 'bytes=0-999', undefined)
    expect(sample.status).toBe(206)
    expect(sample.bytes).toBe(1000)
    expect(sample.rttMs).toBeGreaterThanOrEqual(0)
    expect(sample.ms).toBeGreaterThanOrEqual(sample.rttMs)
  })

  it('stops reading when the server ignores the range', async () => {
    const origin = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'video/mp2t' })
      res.end(Buffer.alloc(500_000, 1))
    })
    const sample = await probeNetwork(`${origin}/segment.ts`, 'bytes=0-1023', undefined)
    // 服务器没按 Range 截断：读够就断开，不该把整个文件拖回来。
    expect(sample.status).toBe(200)
    expect(sample.bytes).toBe(1024)
  })

  it('follows a redirect to the real address', async () => {
    const origin = await serve((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { location: '/real.m3u8' })
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end('#EXTM3U\n#EXTINF:2,\nseg-1.ts\n')
    })
    const sample = await probeNetwork(`${origin}/start`, 'bytes=0-4095', undefined)
    expect(sample.status).toBe(200)
    expect(sample.text).toContain('#EXTM3U')
  })

  it('refuses addresses that are not http', async () => {
    await expect(probeNetwork('file:///etc/passwd', 'bytes=0-9', undefined)).rejects.toThrow('NET_PROBE_BAD_URL')
  })
})
