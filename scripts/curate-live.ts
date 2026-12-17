import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

/**
 * 把公开直播清单里「此刻真的能拉流」的那部分收成我们自己的清单。
 *
 * 为什么要自己收一份：上游清单里绝大多数是 http:// + 裸 IP + 非标准端口，宽带能连，
 * 手机蜂窝基本连不上（运营商侧直接不通）。这里只留 https:// 的，并且逐个真的拉一次
 * 播放列表，拉不到的不写进来——宁可少几个台，也不要给用户一堆点开就转圈的。
 *
 * 用法：npm run live:curate [-- --write]
 * 不带 --write 只打印统计；带上才会覆盖 resources/live/curated.m3u。
 */

const LISTS = [
  'https://raw.githubusercontent.com/Guovin/iptv-api/gd/output/ipv4/result.m3u',
  'https://raw.githubusercontent.com/vbskycn/iptv/master/tv/iptv4.m3u',
  'https://raw.githubusercontent.com/iptv-org/iptv/master/streams/cn.m3u',
  // 这几份的央视频道更全，且多是 https 的 CDN 线路
  'https://raw.githubusercontent.com/YanG-1989/m3u/main/Gather.m3u',
  'https://raw.githubusercontent.com/Kimentanm/aptv/master/m3u/iptv.m3u',
  'https://raw.githubusercontent.com/fanmingming/live/main/tv/m3u/ipv6.m3u',
  'https://raw.githubusercontent.com/ssili126/tv/main/itvlist.m3u',
  'https://raw.githubusercontent.com/wwb521/live/main/tv.m3u',
  'https://raw.githubusercontent.com/zbefine/iptv/main/iptv.m3u',
  'https://raw.githubusercontent.com/suxuang/myIPTV/main/ipv4.m3u',
  // 央视的 https 线路在别处更全。这几份是逐个仓库翻出来的，它们的央视多走运营商 CDN。
  'https://raw.githubusercontent.com/best-fan/iptv-sources/main/cn_all.m3u8',
  'https://raw.githubusercontent.com/best-fan/iptv-sources/main/cn_cctv.m3u8',
  'https://raw.githubusercontent.com/qwerttvv/Beijing-IPTV/master/IPTV-Mobile.m3u',
  'https://raw.githubusercontent.com/suxuang/myIPTV/main/%E7%A7%BB%E5%8A%A8IPTV.m3u',
  'https://raw.githubusercontent.com/suxuang/myIPTV/main/APTV%E6%89%8B%E6%9C%BA%E4%B8%93%E4%BA%AB.m3u',
  'https://raw.githubusercontent.com/hujingguang/ChinaIPTV/main/cnTV1_ALL.m3u8',
  'https://raw.githubusercontent.com/akiralereal/iptv/main/IPTV.m3u',
  'https://raw.githubusercontent.com/BurningC4/Chinese-IPTV/master/TV-IPV4.m3u',
  'https://raw.githubusercontent.com/xisohi/CHINA-IPTV/main/TV/live.txt',
]

const TARGET = resolve('resources/live/curated.m3u')
const CONCURRENCY = 24
const TIMEOUT_MS = 8000

interface Entry { name: string; url: string; group?: string }

const get = async (url: string) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { 'user-agent': 'Mozilla/5.0' } })
  if (!response.ok) throw new Error('HTTP ' + response.status)
  return await response.text()
}

/**
 * 有的清单会在地址后面接自己的标记（`...m3u8$LR•IPV4『线路27』`），
 * 那不是地址的一部分，带上就一定拉不到。
 */
const sanitizeUrl = (url: string): string | null => {
  const cut = /\.(m3u8|mp4|flv|ts)(?![a-z0-9])/i.exec(url)
  const clean = cut ? url.slice(0, cut.index + cut[0].length) : url
  if (!/^https?:\/\//.test(clean)) return null
  // 地址里出现空格或非 ASCII 的都是拼过的，不是真地址
  if (!/^[\x21-\x7e]+$/.test(clean)) return null
  return clean
}

/**
 * 上游清单爱在台名后面挂画质和可用性标记（`CCTV13 (1080p)`、`农安新闻 [Geo-blocked]`），
 * 那是给看清单的人用的，进了播放器的频道表只是噪声。
 */
const normalizeName = (name: string) => name
  .replace(/\s*[([][^)\]]*[)\]]\s*/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  // 「CCTV1」和「CCTV-1」是同一个台，统一写法，同名线路才会合成一条。
  .replace(/^CCTV-?(\d{1,2})$/i, (_, number: string) => 'CCTV-' + number)

const harvest = (text: string, into: Entry[]) => {
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim()
    if (line.startsWith('#EXTINF')) {
      const url = (lines[i + 1] ?? '').trim()
      if (!url || url.startsWith('#')) continue
      const name = normalizeName(/,([^,]*)$/.exec(line)?.[1] ?? '')
      const group = /group-title="([^"]*)"/.exec(line)?.[1]
      const clean = sanitizeUrl(url)
      if (name && clean && name.length <= 24) into.push({ name, url: clean, group })
      continue
    }
    // 另一种常见的纯文本清单：一行一个「台名,地址」，分类写成「台名,#genre#」。
    if (line.startsWith('#') || !line.includes(',')) continue
    const cut = line.lastIndexOf(',')
    const name = normalizeName(line.slice(0, cut))
    const clean = sanitizeUrl(line.slice(cut + 1).trim())
    if (name && clean && name.length <= 24) into.push({ name, url: clean })
  }
}

const firstPlayableLine = (text: string) => text
  .split(/\r?\n/)
  .map(line => line.trim())
  .find(line => line && !line.startsWith('#'))

/**
 * 真拉一次：先要播放列表，再把第一条切片（或第一个码率）也拉下来。
 *
 * 只看播放列表不够——很多线路的播放列表是对的，切片却是 404，点开就是一直转圈。
 * 这一步是这份清单和上游清单最大的差别。
 */
const alive = async (entry: Entry) => {
  try {
    const started = Date.now()
    const response = await fetch(entry.url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'user-agent': 'Mozilla/5.0' } })
    if (response.status !== 200 && response.status !== 206) return null
    const text = await response.text()
    if (!text.includes('#EXTM3U')) return null
    let playlist = text
    let base = entry.url
    // 主播放列表：先跟到第一个码率那一层
    const variant = firstPlayableLine(playlist)
    if (variant && !/\.(ts|m4s|aac)(\?|$)/i.test(variant)) {
      const next = new URL(variant, base).href
      const sub = await fetch(next, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'user-agent': 'Mozilla/5.0' } })
      if (sub.status >= 400) return null
      playlist = await sub.text()
      base = next
    }
    const segment = firstPlayableLine(playlist)
    if (!segment) return null
    const segmentUrl = new URL(segment, base).href
    const piece = await fetch(segmentUrl, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'user-agent': 'Mozilla/5.0', range: 'bytes=0-4095' } })
    if (piece.status >= 400) return null
    const bytes = await piece.arrayBuffer()
    if (bytes.byteLength === 0) return null
    return { ...entry, ms: Date.now() - started }
  } catch {
    return null
  }
}

const pool = async <T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> => {
  const results: R[] = []
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next]!
      next += 1
      results.push(await run(item))
    }
  }))
  return results
}

const groupOf = (name: string) => /CCTV|中央/.test(name) ? '央视' : /卫视/.test(name) ? '卫视' : '地方'

/**
 * 省级广电的 CDN 只放自己省的台。聚合清单里常把「CCTV13」安到浙江的地址上，
 * 于是点央视出来的是浙江台——名字和地址对不上的，一律不要。
 */
const PROVINCE_CDNS: ReadonlyArray<{ host: RegExp; names: RegExp }> = [
  { host: /cztv\.com|cztvcloud\.com/, names: /浙江|杭州|宁波|温州|绍兴|金华|丽水|衢州|湖州|嘉兴|舟山|台州|钱江|民生|教科/ },
  { host: /hebyun\.com\.cn|hebtv\.com/, names: /河北|邯郸|邢台|石家庄|唐山|保定|承德|张家口|秦皇岛|沧州|廊坊|衡水/ },
  { host: /nmtv\.cn/, names: /内蒙古/ },
  { host: /jlntv\.cn/, names: /吉林|延边/ },
  { host: /hljtv\.com/, names: /黑龙江/ },
  { host: /voc\.com\.cn/, names: /湖南/ },
  { host: /qtv\.com\.cn|zohi\.tv/, names: /青岛|福州|福建/ },
  { host: /shaoxing\.com\.cn/, names: /绍兴/ },
  { host: /hrbtv\.net/, names: /哈尔滨|黑龙江/ },
]

/**
 * 只对「央视」这个名字设防：省级 CDN 上挂着 CCTV 名号的，多半是聚合站安错了台，
 * 点开是浙江台。卫视和地方台的名字上游基本是对的，不必牵连。
 */
const matchesItsHost = (entry: { name: string; url: string }) => {
  if (!/CCTV|中央/i.test(entry.name)) return true
  let host = ''
  try { host = new URL(entry.url).hostname } catch { return false }
  const rule = PROVINCE_CDNS.find(item => item.host.test(host))
  return !rule
}

const main = async () => {
  const raw: Entry[] = []
  for (const list of LISTS) {
    try {
      harvest(await get(list), raw)
    } catch (error) {
      console.warn('清单取不到，跳过：' + list + ' ' + String(error).slice(0, 60))
    }
  }
  /**
   * 只要 https：手机蜂窝上 http + 裸 IP 那一类基本不通。
   * 清单里写着 http 的，先按同一路径换 https 再试一次——同一台 CDN 两种协议都开的情况很常见，
   * 换得成就多一个蜂窝能用的台。
   */
  const secure = new Map<string, Entry>()
  for (const entry of raw) {
    const url = entry.url.startsWith('http://') ? 'https://' + entry.url.slice('http://'.length) : entry.url
    if (!url.startsWith('https://')) continue
    if (!secure.has(url)) secure.set(url, { ...entry, url })
  }
  console.log(`候选 ${raw.length} 条，https ${secure.size} 条，开始逐条验活…`)
  const alive_ = (await pool([...secure.values()], CONCURRENCY, alive)).filter((entry): entry is Entry & { ms: number } => entry !== null)
  console.log(`验活通过 ${alive_.length} 条`)
  /**
   * 同一个地址在清单里被安上好几个不同台名的，是聚合站轮换垃圾源，
   * 留着就会出现「点内蒙古卫视看到浙江台」这种事。
   */
  const namesPerUrl = new Map<string, Set<string>>()
  for (const entry of raw) {
    const set = namesPerUrl.get(entry.url) ?? new Set<string>()
    set.add(entry.name)
    namesPerUrl.set(entry.url, set)
  }
  const trustworthy = alive_
    .filter(entry => (namesPerUrl.get(entry.url)?.size ?? 0) < 3)
    .filter(matchesItsHost)
  console.log(`剔除一个地址挂多个台名、或名字和地址对不上的 ${alive_.length - trustworthy.length} 条`)
  alive_.splice(0, alive_.length, ...trustworthy)
  // 同一个台多条线路时留最快的那条。名字按小写比较：上游有的写「苏州4k」有的写「苏州4K」，
  // 当成两个台会落进播放列表里同一个 id，最后只会显示一个。
  const best = new Map<string, Entry & { ms: number }>()
  for (const entry of alive_) {
    const key = entry.name.toLowerCase()
    const current = best.get(key)
    if (!current || entry.ms < current.ms) best.set(key, entry)
  }
  const channels = [...best.values()].sort((a, b) => groupOf(a.name).localeCompare(groupOf(b.name)) || a.name.localeCompare(b.name))
  console.log(`去重后 ${channels.length} 个台（央视 ${channels.filter(c => groupOf(c.name) === '央视').length}，卫视 ${channels.filter(c => groupOf(c.name) === '卫视').length}）`)
  const text = [
    '#EXTM3U',
    `# 由 npm run live:curate 生成：只收 https 且此刻真的能拉流的线路。`,
    `# 上次验证：${new Date().toISOString().slice(0, 10)}　共 ${channels.length} 个台`,
    ...channels.flatMap(channel => [
      `#EXTINF:-1 group-title="${groupOf(channel.name)}",${channel.name}`,
      channel.url,
    ]),
    '',
  ].join('\n')
  if (!process.argv.includes('--write')) {
    console.log('（没有写文件；加 --write 才会覆盖 ' + TARGET + '）')
    return
  }
  mkdirSync(dirname(TARGET), { recursive: true })
  writeFileSync(TARGET, text)
  writeFileSync(resolve('.tmp/live-curated-report.json'), JSON.stringify(channels, null, 1))
  console.log('已写入 ' + TARGET)
}

void main()
