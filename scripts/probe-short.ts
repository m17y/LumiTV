import { ShortDramaSource } from '../src/main/data/short'

const all = require('../resources/play-sources.json').sources
  .filter((s: any) => s.enabled !== false)
  .map((s: any) => ({ key: s.key, name: s.name, api: s.api, priority: s.priority ?? 0 }))
  .sort((a: any, b: any) => b.priority - a.priority)

// SHORT_OLD=1 还原改之前的样子：先按优先级砍前八个，再一个个去问
const sources = process.env.SHORT_OLD ? all.slice(0, 8) : all

const asked = new Map<string, number>()

const run = async () => {
  const short = new ShortDramaSource({
    sources: async () => sources,
    fetchText: async (url: string, signal?: AbortSignal) => {
      const u = new URL(url)
      asked.set(u.hostname, (asked.get(u.hostname) ?? 0) + 1)
      const t = Date.now()
      try {
        const res = await fetch(url, { signal: signal ?? AbortSignal.timeout(7000) })
        if (!res.ok) throw new Error('HTTP ' + res.status)
        return await res.text()
      } catch (error) {
        console.log('  ✗ ' + u.hostname + ' ' + (Date.now() - t) + 'ms ' + String(error).slice(0, 60))
        throw error
      }
    },
  })

  const t0 = Date.now()
  const { genres } = await short.filters()
  console.log('filters', JSON.stringify(genres), Date.now() - t0, 'ms')

  for (const genre of [undefined, '短剧', '古装']) {
    const t = Date.now()
    const page = await short.channel({ sort: 'hot', genre } as any, undefined)
    const bySource = new Map<string, number>()
    for (const item of page.items) {
      const key = item.id.split('-')[1]!
      bySource.set(key, (bySource.get(key) ?? 0) + 1)
    }
    console.log('')
    console.log('genre=' + (genre ?? '(全部)') + ': ' + page.items.length + ' 条 / ' + (Date.now() - t) + 'ms / next=' + page.next)
    console.log('  来自:', [...bySource].map(([k, n]) => k + ':' + n).join(' '))
    console.log('  例:', page.items.slice(0, 3).map(i => i.title + (i.episodes ? '(' + i.episodes + '集)' : '')).join(' / '))
  }

  console.log('')
  console.log('请求次数:', [...asked].map(([h, n]) => h + ':' + n).join(' '))
}

void run().catch(error => { console.error('FAILED', error); process.exit(1) })
