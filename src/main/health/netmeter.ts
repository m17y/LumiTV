import http from 'node:http'
import https from 'node:https'
import { NET_TEXT_LIMIT, type NetResponse } from '../../shared/netmeter'

const MAX_REDIRECTS = 3
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36'

/**
 * 头部取样：只读回 Range 要的那一小段，量出首字节时间和下载速度。
 * 走主进程而不是渲染进程，是因为媒体地址基本不带 CORS 头，页面里 fetch 会被浏览器拦掉。
 */
export function probeNetwork(url: string, range: string, signal: AbortSignal | undefined): Promise<NetResponse> {
  const limit = Number(/-([0-9]+)$/.exec(range)?.[1] ?? 0) + 1
  return request(url, range, limit, signal, 0)
}

function request(url: string, range: string, limit: number, signal: AbortSignal | undefined, redirects: number): Promise<NetResponse> {
  return new Promise<NetResponse>((resolve, reject) => {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      reject(new Error('NET_PROBE_BAD_URL'))
      return
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new Error('NET_PROBE_BAD_URL'))
      return
    }
    let done = false
    const fail = (error: Error) => {
      if (done) return
      done = true
      reject(error)
    }
    const sentAt = performance.now()
    const lib = parsed.protocol === 'http:' ? http : https
    const req = lib.request(parsed, {
      method: 'GET',
      signal,
      headers: {
        'Range': range,
        'Accept-Encoding': 'identity',
        'User-Agent': USER_AGENT,
        'Connection': 'keep-alive',
      },
    }, res => {
      const firstByteAt = performance.now()
      const status = res.statusCode ?? 0
      const location = res.headers.location
      if (status >= 300 && status < 400 && location) {
        res.resume()
        if (redirects >= MAX_REDIRECTS) {
          fail(new Error('NET_PROBE_REDIRECTS'))
          return
        }
        const next = new URL(location, parsed).href
        request(next, range, limit, signal, redirects + 1).then(resolve, reject)
        return
      }
      const chunks: Buffer[] = []
      let received = 0
      const finish = () => {
        if (done) return
        done = true
        resolve({
          status,
          rttMs: Math.max(0, firstByteAt - sentAt),
          ms: Math.max(0, performance.now() - sentAt),
          bytes: received,
          ...(received > 0 && received <= NET_TEXT_LIMIT ? { text: Buffer.concat(chunks).toString('utf8') } : {}),
        })
      }
      res.on('data', (chunk: Buffer) => {
        if (received < limit) {
          const room = limit - received
          const take = chunk.length <= room ? chunk : chunk.subarray(0, room)
          chunks.push(take)
          received += take.length
        }
        // 服务器没按 Range 截断（少见）：读够了就断开，取样不该把整集拖下来。
        // 按 Range 截断的话正文正好是 limit 字节，让它自己结束，连接还能留着复用。
        if (received >= limit && status === 200) {
          res.destroy()
          finish()
        }
      })
      res.on('end', finish)
      res.on('close', finish)
      res.on('error', fail)
    })
    req.on('error', fail)
    req.end()
  })
}
