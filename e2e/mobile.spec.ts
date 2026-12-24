import { expect, test, type Page } from '@playwright/test'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { extra } from '../src/copy.extra'
import { initialUserState } from '../src/shared/user-state'
import bundledRules from '../resources/play-sources.json'

const origin = 'http://127.0.0.1:29693'
const work = 'db-1001'
const primary = 'user-state'
const backup = 'user-state-backup'

function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { open, wait }
}

async function touchSwipe(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  const session = await page.context().newCDPSession(page)
  try {
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] })
    for (let step = 1; step <= 12; step++) {
      await page.waitForTimeout(16)
      await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{
        x: from.x + (to.x - from.x) * step / 12,
        y: from.y + (to.y - from.y) * step / 12,
      }] })
    }
    // Release a stationary finger so a fling cannot consume the next tap.
    await page.waitForTimeout(250)
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  } finally {
    await session.detach()
  }
}

async function mobileFixture(page: Page, platform: 'android' | 'ios' | 'ipados', fixtureOrigin = origin) {
  const origin = fixtureOrigin
  const files = new Map<string, string>()
  const failures = { read: false, write: false, sourceManifest: false, bundledManifest: false }
  const customCatalogue = { empty: false }
  const writes: string[] = []
  const sources = ['a', 'b', 'c'].map((key, i) => ({
    key, name: key, api: 'https://' + key + '.fixture.example.org/vod', enabled: true, priority: i + 1,
    adPaths: [], fingerprints: [],
  }))
  const playlist = { beforeRead: async () => {}, contents: '', manifests: new Map<string, string>() }
  const registeredPlaylists = new Map<string, string>()
  const subject = { beforeRead: async () => {} }
  const requests: string[] = []
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname
    if (path === '/resources/play-sources.json' && failures.bundledManifest) return route.fulfill({ status: 404 })
    if (path === '/__lumi/config.json') {
      return route.fulfill({ json: { token: 'test-token', platform, origin, version: '1.2.5' } })
    }
    if (path.startsWith('/__lumi/storage/')) {
      const key = decodeURIComponent(path.substring('/__lumi/storage/'.length))
      if (request.method() === 'GET') {
        if (key === primary && failures.read) return route.fulfill({ status: 500 })
        const body = files.get(key)
        return body === undefined ? route.fulfill({ status: 404 }) : route.fulfill({ body })
      }
      const body = request.postData()
      if (body === null) throw new Error('Missing file contents')
      if (key === primary && failures.write) return route.fulfill({ status: 500 })
      writes.push(key)
      files.set(key, body)
      return route.fulfill({ status: 204 })
    }
    if (path === '/__lumi/fetch') {
      const payload = request.postDataJSON() as { url: string; publicOnly?: boolean; followRedirects?: boolean; headers?: Record<string, string> }
      const upstream = new URL(payload.url)
      requests.push(upstream.host)
      if (upstream.href === 'https://raw.githubusercontent.com/m17y/LumiTV/main/resources/play-sources.json') {
        if (!payload.publicOnly || payload.followRedirects !== false) return route.fulfill({ status: 403 })
        if (failures.sourceManifest) return route.fulfill({ status: 503 })
        return route.fulfill({ json: { version: bundledRules.version + 1, verifiedAt: '2026-11-24', maxDropRatio: 0.15, foreignBlockMaxSeconds: 60, sources } })
      }
      if (upstream.hostname === 'top.baidu.com') {
        const board = upstream.searchParams.get('tab') === 'teleplay' ? 'teleplay' : 'movie'
        return route.fulfill({ json: { success: true, data: { cards: [{ component: 'tabImgInfoList', content: [{ content: Array.from({ length: 6 }, (_, i) => ({
          title: `热搜${i + 1}`, hotScore: { value: 1000 - i, desc: '热搜指数' }, Sa: 'fyb_' + board,
        })) }] }] } } })
      }
      if (upstream.pathname.includes('/search/movie')) {
        return route.fulfill({ json: { items: [
          { id: '1001', title: '回归影片', type: 'movie', genres: ['剧情'], card_subtitle: '2023 / 中国大陆 / 剧情', pic: { normal: 'https://img1.doubanio.com/view/photo/s_ratio_poster/public/p1001.jpg' }, rating: { value: 8.2 }, year: 2023 },
          { id: '1002', title: '回归影片 第二部', type: 'movie', genres: ['剧情'], card_subtitle: '2024 / 中国大陆 / 剧情', pic: { normal: 'https://img1.doubanio.com/view/photo/s_ratio_poster/public/p1002.jpg' }, rating: { value: 8.0 }, year: 2024 },
        ] } })
      }
      if (upstream.pathname.endsWith('/movie/1001')) {
        await subject.beforeRead()
        return route.fulfill({ json: {
          id: '1001', type: 'movie', title: '回归影片', year: '2023', durations: ['40分钟'],
        } })
      }
      if (upstream.pathname.endsWith('/movie/recommend')) {
        const items = Array.from({ length: 36 }, (_, i) => ({
          id: String(i + 1100), title: '频道影片 ' + (i + 1), type: 'movie',
          genres: ['剧情'], card_subtitle: '2023 / 中国大陆 / 剧情', rating: { value: 8 }, year: 2023,
        }))
        return route.fulfill({ json: { items, total: items.length, count: items.length } })
      }
      const source = sources.find(entry => new URL(entry.api).host === upstream.host)
      const shortQuery = upstream.searchParams.get('ac')
      if (source && upstream.pathname === '/vod' && shortQuery === 'list') {
        // 每一家的分类表：'a' 的「短剧」是空的（内容都在古装仙侠里），和线上那几家一个样。
        return route.fulfill({ json: { class: source.key === 'a'
          ? [{ type_id: 38, type_name: '短剧' }, { type_id: 43, type_name: '古装仙侠' }, { type_id: 1, type_name: '电影' }]
          : [{ type_id: 38, type_name: '短剧' }, { type_id: 54, type_name: '爽文短剧' }, { type_id: 1, type_name: '电影' }] } })
      }
      if (source && upstream.pathname === '/vod' && shortQuery === 'detail') {
        const type = upstream.searchParams.get('t')
        const record = (id: string, index: number) => ({
          vod_id: id,
          vod_name: `${source.key}号短剧${index + 1}`,
          type_name: source.key === 'a' ? '古装仙侠' : '短剧',
          vod_year: '2026',
          vod_remarks: '全集',
          vod_pic: 'https://img1.doubanio.com/view/photo/s_ratio_poster/public/p1001.jpg',
          vod_play_url: '第1集$https://media.fixture.example.org/' + source.key + '.mp4#第2集$https://media.fixture.example.org/' + source.key + '.mp4',
        })
        // 详情按 vod_id 取一条：频道列表和详情必须能对上，否则点进去是「条目不存在」。
        // 只有短剧的 id 走这条；普通片源条目的 ac=detail 还是下面那条通用响应。
        const ids = upstream.searchParams.get('ids')
        if (ids && /^[abc](38|43|54)\d$/.test(ids)) return route.fulfill({ json: { list: [record(ids, Number(ids.slice(-1)) || 0)] } })
        if (ids) return route.fulfill({ json: { list: [{ vod_id: ids, vod_name: '回归影片', vod_year: '2023', type_name: '电影', vod_play_from: 'fixture', vod_play_url: '正片$https://media.fixture.example.org/' + source.key + (source.key === 'b' ? '.m3u8' : '.mp4') }] } })
        const filled = type === '43' || type === '38' || type === '54'
        const items = filled ? Array.from({ length: 4 }, (_, i) => record(source.key + type + i, i)) : []
        // 'a' 的「短剧」档是空的：频道得换到古装仙侠，而不是交一张白卷。
        return route.fulfill({ json: { pagecount: 2, list: source.key === 'a' && type === '38' ? [] : items } })
      }
      if (source && upstream.pathname === '/vod') {
        return route.fulfill({ json: { list: [{
          vod_id: '1', vod_name: '回归影片', vod_year: '2023', type_name: '电影', vod_play_from: 'fixture',
          vod_play_url: '正片$https://media.fixture.example.org/' + source.key + (source.key === 'b' ? '.m3u8' : '.mp4'),
        }] } })
      }
      const manifest = playlist.manifests.get(upstream.href)
      if (manifest !== undefined) return route.fulfill({ body: manifest })
      if (upstream.pathname === '/b.m3u8') {
        await playlist.beforeRead()
        return route.fulfill({ body: '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nsegment.ts\n#EXT-X-ENDLIST\n' })
      }
      if (upstream.href === 'https://raw.githubusercontent.com/m17y/LumiTV/main/resources/live-sources.json') {
        // 版本要比包里那份高：远端清单才会赢，夹具里这些台才出得来。
        return route.fulfill({ json: { version: 999, sources: [{
          key: 'fixture-live', name: '回归直播源', priority: 10, default: true,
          urls: ['https://live.example.org/list.m3u'],
        }] } })
      }
      if (upstream.hostname === 'live.example.org' && payload.publicOnly) {
        if (upstream.pathname === '/list.m3u') {
          return route.fulfill({ body: [
            '#EXTM3U',
            '#EXTINF:-1 group-title="回归",回归一台',
            'https://live.example.org/one.mp4',
            '#EXTINF:-1 group-title="回归",回归二台',
            'https://live.example.org/two.mp4',
          ].join('\n') })
        }
        if (upstream.pathname === '/second.m3u') {
          return route.fulfill({ body: ['#EXTM3U', '#EXTINF:-1 group-title="回归",回归一台', 'https://live.example.org/three.mp4'].join('\n') })
        }
      }
      if (upstream.hostname === 'portal.example.org') {
        const link = upstream.pathname === '/index.php/help.html'
          ? '<a href="https://xml.example.org/api.php/seaxml/vod/at/xml/">XML 接口</a>'
          : '<a href="/index.php/help.html">采集帮助</a>'
        return route.fulfill({ body: '<!doctype html>' + link })
      }
      if (upstream.hostname === 'xml.example.org' && payload.publicOnly) {
        const path = upstream.pathname
        if (path === '/api.php/seaxml/vod/at/xml/') {
          return route.fulfill({ contentType: 'application/xml', body: `<rss version="5.1"><list pagecount="1">
            <video><id>1</id><name>回归影片</name><year>2023</year><type>电影</type>
            <dl><dd flag="stream"><![CDATA[正片$https://xml.example.org/stream.m3u8$player]]></dd></dl></video></list></rss>` })
        }
        if (path === '/stream.m3u8') {
          return route.fulfill({ body: '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nvideo.ts\n#EXT-X-ENDLIST\n' })
        }
      }
      if (upstream.hostname === 'custom.catalog.example.org') {
        if (!payload.publicOnly) return route.fulfill({ status: 403 })
        if (upstream.pathname === '/repo.json') {
          return route.fulfill({ json: { sites: [{ name: '仓库 HTTP 片源', type: 4, api: '/vod' }], lives: [{ url: '/live.m3u' }] } })
        }
        if (upstream.searchParams.has('play')) {
          const file = upstream.searchParams.get('play') === 'split-11' ? 'master.m3u8' : 'index.m3u8'
          return route.fulfill({ json: { url: 'https://custom.catalog.example.org/stream/' + file, header: {
            Referer: 'https://player.example.org/', 'User-Agent': 'LumiFixture/2.0', Accept: 'video/*',
          } } })
        }
        if (upstream.pathname.startsWith('/stream/')) {
          if (payload.headers?.referer !== 'https://player.example.org/' || payload.headers['user-agent'] !== 'LumiFixture/2.0' ||
              payload.headers.accept !== 'video/*') return route.fulfill({ status: 403 })
          const media = (segment: string) => ['#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXTINF:10,', segment, '#EXT-X-ENDLIST'].join('\n')
          switch (upstream.pathname) {
            case '/stream/index.m3u8':
              return route.fulfill({ body: '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF:10,\nvideo.ts\n#EXT-X-ENDLIST\n' })
            case '/stream/master.m3u8':
              return route.fulfill({ body: [
                '#EXTM3U',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="普通话, 立体声",DEFAULT=YES,URI="audio/list.m3u8"',
                '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="中文字幕",URI="subtitles.m3u8"',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="other",NAME="其他",URI="other.m3u8"',
                '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080,AUDIO="a",SUBTITLES="s"',
                'video/list.m3u8',
              ].join('\n') })
            case '/stream/video/list.m3u8': return route.fulfill({ body: media('video.m4s') })
            case '/stream/audio/list.m3u8': return route.fulfill({ body: media('audio.aac') })
            case '/stream/subtitles.m3u8': return route.fulfill({ body: media('captions.vtt') })
            default: return route.fulfill({ status: 404 })
          }
        }
        if (customCatalogue.empty) return route.fulfill({ json: { list: [] } })
        const row = { vod_id: '11', vod_name: '回归影片' }
        return route.fulfill({ json: { list: [upstream.searchParams.has('ids') ? {
          ...row, vod_year: '2023', type_name: '电影', vod_play_from: 'fixture',
          vod_play_url: upstream.pathname === '/split-vod' ? '正片$split-11' : '正片$play-11',
        } : row] } })
      }
      return route.fulfill({ status: 404 })
    }
    if (path === '/__lumi/playlist') {
      playlist.contents = request.postData() ?? ''
      const id = String(registeredPlaylists.size + 1)
      registeredPlaylists.set(id, playlist.contents)
      return route.fulfill({ json: { id } })
    }
    const registered = /^\/__lumi\/playlist\/test-token\/(\d+)\.m3u8$/.exec(path)
    if (registered) {
      const body = registeredPlaylists.get(registered[1]!)
      return body === undefined ? route.fulfill({ status: 404 }) : route.fulfill({ body, contentType: 'application/vnd.apple.mpegurl' })
    }
    if (path === '/__lumi/native/fullscreen') return route.fulfill({ status: 204 })
    if (path.startsWith('/__lumi/img/')) return route.fulfill({ status: 404 })
    if (path.startsWith('/__lumi/seg/')) return route.fulfill({ body: castVideo, contentType: 'video/mp4' })
    const file = path === '/' ? 'index.html' : path.substring(1)
    return route.fulfill({ path: join('dist-mobile', file) })
  })
  return { files, failures, writes, playlist, subject, requests, sources, customCatalogue }
}

// A generated, silent 30-second clip for exercising real media loads and seeks.
const castVideo = readFileSync(join('e2e', 'fixtures', 'cast.mp4'))
const portraitVideo = readFileSync(join('e2e', 'fixtures', 'cast-portrait.mp4'))

async function videoHost() {
  const server = createServer((request, response) => {
    if (request.method === 'OPTIONS') {
      response.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Range' }).end()
      return
    }
    const data = (request.url ?? '').includes('portrait') ? portraitVideo : castVideo
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
    const start = range ? Number(range[1]) : 0
    const end = range?.[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1
    response.writeHead(range ? 206 : 200, {
      'Content-Type': 'video/mp4', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*',
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${data.length}` } : {}),
    }).end(data.subarray(start, end + 1))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Video fixture did not bind TCP')
  return { origin: `http://127.0.0.1:${address.port}`, close: () => { server.close(); server.closeAllConnections() } }
}

test('the embedded player buffers during playback and can resume a paused clip near its end', async ({ page, browserName }) => {
  const host = await videoHost()
  page.once('close', host.close)
  const { sources } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android', host.origin)
  sources.splice(1)
  await page.route(`${host.origin}/__lumi/seg/test-token?*`, route => route.continue())
  await page.goto(`${host.origin}/#/detail/${work}`)
  const video = page.locator('.player__video')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2)
  await expect(page.locator('.player__top').getByText('预缓冲', { exact: true })).toHaveCount(0)
  if (await video.evaluate((v: HTMLVideoElement) => v.paused)) await page.locator('.player__bigplay').tap()
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) =>
    v.currentTime > 0.5 && !v.paused && v.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA,
  )).toBe(true)

  await page.locator('.player__play').tap()
  await expect(video).toHaveJSProperty('paused', true)
  await video.evaluate((v: HTMLVideoElement) => { v.currentTime = 24 })
  // 要问的是「跳转生效了没有」。webkit 偶尔会把 seeking 挂住（seek 值已经生效但标志位不回），
  // 盯着这个标志位会误报；下面那条「从 24 秒接着播」才是真正想验证的事。
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 20000 }).toBeGreaterThanOrEqual(24)
  await expect(video).toHaveJSProperty('paused', true)
  await page.locator('.player__bigplay').tap()
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 18000 }).toBeGreaterThan(24.5)
})

test('the DLNA player stays local on rejection and hands playback back at the TV position', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Android WebView runtime')
  const host = await videoHost()
  const origin = host.origin
  page.once('close', host.close)
  const { sources } = await mobileFixture(page, 'android', origin)
  sources.splice(1)
  await page.route(`${origin}/__lumi/seg/test-token?*`, route => route.continue())
  const commands: string[] = []
  let starts = 0
  let held = gate()
  let paused = false
  await page.route(`${origin}/__lumi/cast/*`, async route => {
    const request = route.request()
    const action = new URL(request.url()).pathname.split('/').pop()!
    commands.push(action)
    expect(request.headers()['x-lumi-token']).toBe('test-token')
    const payload = request.postDataJSON()
    if (action === 'discover') return route.fulfill({ json: { devices: [{ id: 'tv', name: '客厅电视' }] } })
    if (action === 'start') {
      expect(payload).toMatchObject({ deviceId: 'tv', title: '回归影片', format: 'mp4' })
      expect(payload.url).toContain(`${origin}/__lumi/seg/test-token?`)
      expect(payload.position).toBeGreaterThanOrEqual(5)
      starts++
      await held.wait
      if (starts === 1) return route.fulfill({ status: 502 })
    } else expect(payload.id).toBe('session')
    if (action === 'pause') paused = true
    if (action === 'play') paused = false
    return route.fulfill({ json: { id: 'session', name: '客厅电视', position: action === 'start' ? 5 : 14, paused, stopped: action === 'stop' } })
  })
  await page.goto(`${origin}/#/detail/${work}`)
  const video = page.locator('.player__video')
  const cast = page.getByRole('button', { name: extra.cast, exact: true })
  const dialog = page.getByRole('dialog', { name: extra.cast })
  await expect(cast).toBeEnabled()
  await expect(cast.getByText(extra.cast, { exact: true })).toBeHidden()
  await video.evaluate((v: HTMLVideoElement) => { v.currentTime = 5 })
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false)
  await cast.click()
  await dialog.getByRole('button', { name: '客厅电视' }).click()
  await expect(dialog.getByRole('status')).toHaveText(extra.castConnecting)
  expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false)
  held.open()
  await expect(dialog.getByRole('alert')).toHaveText(extra.castFailed)
  expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false)

  held = gate()
  await dialog.getByRole('button', { name: '客厅电视' }).click()
  held.open()
  await expect(page.locator('.player__cast-status')).toContainText('客厅电视')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true)
  await cast.click()
  await dialog.getByRole('button', { name: '暂停', exact: true }).click()
  await dialog.getByRole('button', { name: '播放', exact: true }).click()
  await dialog.getByRole('button', { name: extra.castStop }).click()
  await expect(page.locator('.player__cast-status')).toHaveCount(0)
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBe(14)
  expect(commands.filter(action => action !== 'status')).toEqual(['discover', 'start', 'start', 'pause', 'play', 'stop'])
})

const fullscreenDevices = [
  { name: 'Android phone', platform: 'android', browser: 'chromium', portrait: { width: 390, height: 844 }, formFactor: 'phone' },
  { name: 'Android tablet', platform: 'android', browser: 'chromium', portrait: { width: 820, height: 1180 }, formFactor: 'tablet' },
  { name: 'iPhone', platform: 'ios', browser: 'webkit', portrait: { width: 390, height: 844 }, formFactor: 'phone' },
  { name: 'iPad', platform: 'ipados', browser: 'webkit', portrait: { width: 820, height: 1180 }, formFactor: 'tablet' },
] as const

test('a rejected native fullscreen request rolls back state and allows the next request', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const requests: boolean[] = []
  await page.route(origin + '/__lumi/native/fullscreen', route => {
    requests.push(route.request().postDataJSON().enabled)
    return route.fulfill({ status: requests.length === 1 ? 503 : 204 })
  })
  await page.goto(origin + '/#/settings')
  await expect(page.getByRole('button', { name: extra.routeManage, exact: true })).toBeVisible()
  const result = await page.evaluate(async () => {
    let rejected = false
    try { await window.lumi.window.fullscreen(true) } catch { rejected = true }
    const restored = await window.lumi.window.getState()
    await window.lumi.window.fullscreen(true)
    const entered = await window.lumi.window.getState()
    await window.lumi.window.fullscreen(false)
    return { rejected, restored: restored.fullscreen, entered: entered.fullscreen, exited: (await window.lumi.window.getState()).fullscreen }
  })
  expect(result).toEqual({ rejected: true, restored: false, entered: true, exited: false })
  expect(requests).toEqual([true, true, false])
})

for (const device of fullscreenDevices) {
  test(`${device.name} keeps playing through fullscreen rotation`, async ({ page, browserName }) => {
    test.skip(browserName !== device.browser, `${device.name} WebView runtime`)
    await page.setViewportSize(device.portrait)
    const host = await videoHost()
    page.once('close', host.close)
    const { sources } = await mobileFixture(page, device.platform, host.origin)
    sources.splice(1)
    await page.route(`${host.origin}/__lumi/seg/test-token?*`, route => route.continue())
    const requests: { path: string; payload: unknown }[] = []
    const enterResponse = gate()
    await page.route(`${host.origin}/__lumi/native/*`, async route => {
      const request = route.request()
      const path = new URL(request.url()).pathname
      const payload = request.postDataJSON() as { enabled?: boolean }
      requests.push({ path, payload })
      if (payload.enabled) await enterResponse.wait
      return route.fulfill({ status: 204 })
    })

    try {
      await page.goto(`${host.origin}/#/detail/${work}`)
      const app = page.locator('.app')
      const watch = page.locator('.mobile-watch')
      const video = watch.locator('.player__video')
      await expect(app).toHaveAttribute('data-form-factor', device.formFactor)
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0)
      const original = await video.elementHandle()
      const startTime = await video.evaluate((element: HTMLVideoElement) => element.currentTime)
      const enter = watch.getByRole('button', { name: '全屏', exact: true })
      const exit = watch.locator('.player__top').getByRole('button', { name: '退出全屏', exact: true })
      await enter.tap()
      await expect(watch).toHaveAttribute('data-fullscreen', '')
      const path = '/__lumi/native/fullscreen'
      await expect.poll(() => requests).toEqual([{ path, payload: { enabled: true } }])

      await page.setViewportSize({ width: device.portrait.height, height: device.portrait.width })
      await expect(app).toHaveAttribute('data-form-factor', device.formFactor)
      expect(await video.evaluate((element, previous) => element === previous, original)).toBe(true)
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(startTime)

      const controls = watch.locator('.player__bar')
      const pause = await controls.getByRole('button', { name: '暂停', exact: true }).boundingBox()
      const speed = await controls.getByRole('button', { name: '倍速', exact: true }).boundingBox()
      const midpoint = await page.evaluate(() => innerWidth / 2)
      expect(pause!.x + pause!.width / 2).toBeLessThan(midpoint)
      expect(speed!.x + speed!.width / 2).toBeGreaterThan(midpoint)
      await expect(watch.getByRole('button', { name: '退出全屏', exact: true })).toHaveCount(1)
      expect(await page.evaluate(() => window.__lumiHandleBack?.())).toBe('handled')
      await page.keyboard.press('Escape')
      await page.keyboard.press('f')
      await expect(watch).toHaveAttribute('data-fullscreen', '')

      await exit.tap()
      await expect(watch).not.toHaveAttribute('data-fullscreen', '')
      expect(requests).toEqual([{ path, payload: { enabled: true } }])
      enterResponse.open()
      await expect.poll(() => requests).toEqual([{ path, payload: { enabled: true } }, { path, payload: { enabled: false } }])
      await page.setViewportSize(device.portrait)
      expect(await video.evaluate((element, previous) => element === previous, original)).toBe(true)
    } finally {
      enterResponse.open()
    }
  })
}

test('Android tablet keeps the DLNA picker and session across rotation', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Android WebView runtime')
  const portrait = { width: 820, height: 1180 }
  const landscape = { width: 1180, height: 820 }
  await page.setViewportSize(portrait)
  const host = await videoHost()
  const origin = host.origin
  page.once('close', host.close)
  const { sources } = await mobileFixture(page, 'android', origin)
  sources.splice(1)
  await page.route(`${origin}/__lumi/seg/test-token?*`, route => route.continue())
  const commands: string[] = []
  await page.route(`${origin}/__lumi/cast/*`, async route => {
    const request = route.request()
    const action = new URL(request.url()).pathname.split('/').pop()!
    commands.push(action)
    if (action === 'discover') return route.fulfill({ json: { devices: [{ id: 'tv', name: '客厅电视' }] } })
    if (action === 'start') expect(request.postDataJSON()).toMatchObject({ deviceId: 'tv', format: 'mp4' })
    else expect(request.postDataJSON()).toEqual({ id: 'session' })
    return route.fulfill({ json: { id: 'session', name: '客厅电视', position: 14, paused: false, stopped: action === 'stop' } })
  })

  await page.goto(`${origin}/#/detail/${work}`)
  const app = page.locator('.app')
  const video = page.locator('.player__video')
  const cast = page.getByRole('button', { name: extra.cast, exact: true })
  const label = cast.getByText(extra.cast, { exact: true })
  const dialog = page.getByRole('dialog', { name: extra.cast })
  const device = dialog.getByRole('button', { name: '客厅电视' })
  await expect(app).toHaveAttribute('data-form-factor', 'tablet')
  await expect(label).toBeVisible()
  await cast.tap()
  await expect(device).toBeVisible()
  await page.setViewportSize(landscape)
  await expect(app).toHaveAttribute('data-form-factor', 'tablet')
  await device.tap()
  await expect(cast).toHaveAttribute('data-active', '')
  await expect(label).toBeVisible()
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true)

  await page.setViewportSize(portrait)
  await expect(cast).toHaveAttribute('data-active', '')
  await cast.tap()
  await expect(dialog.getByText(/正在投屏至 客厅电视/)).toBeVisible()
  await dialog.getByRole('button', { name: extra.castStop }).tap()
  await expect(dialog).toBeHidden()
  await expect(cast).not.toHaveAttribute('data-active', '')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBe(14)
  expect(commands.filter(action => action !== 'status')).toEqual(['discover', 'start', 'stop'])
})

test('iPad keeps AirPlay across rotation and returns to the local route on disconnect', async ({ page, browserName }) => {
  test.skip(browserName !== 'webkit', 'iPad WebKit runtime')
  const host = await videoHost()
  const receiver = await videoHost()
  const origin = host.origin
  page.once('close', () => { host.close(); receiver.close() })
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.addInitScript(() => {
    Object.defineProperty(HTMLMediaElement.prototype, 'webkitShowPlaybackTargetPicker', { configurable: true, value: function (this: HTMLVideoElement) {
      Object.defineProperty(this, 'webkitCurrentPlaybackTargetIsWireless', { configurable: true, writable: true, value: true })
      this.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged'))
    } })
  })
  const { sources } = await mobileFixture(page, 'ipados', origin)
  sources.splice(1)
  const relay = receiver.origin + '/play/test/video.mp4'
  await page.route(`${origin}/__lumi/seg/test-token?*`, route => route.continue())
  await page.route(relay, route => route.continue())
  const actions: string[] = []
  await page.route(`${origin}/__lumi/cast/*`, async route => {
    const action = new URL(route.request().url()).pathname.split('/').pop()!
    actions.push(action)
    if (action === 'prepare') {
      expect(route.request().postDataJSON().url).toContain(`${origin}/__lumi/seg/test-token?`)
      return route.fulfill({ json: { id: 'airplay', url: relay } })
    }
    expect(route.request().postDataJSON()).toEqual({ id: 'airplay' })
    return route.fulfill({ json: {} })
  })
  await page.goto(`${origin}/#/detail/${work}`)
  const app = page.locator('.app')
  const video = page.locator('.player__video')
  const cast = page.getByRole('button', { name: extra.cast, exact: true })
  const label = cast.getByText(extra.cast, { exact: true })
  await expect(app).toHaveAttribute('data-form-factor', 'tablet')
  await expect(cast).toBeEnabled()
  await expect(label).toBeVisible()
  await cast.click()
  const picker = page.getByRole('button', { name: extra.castAirPlay })
  await expect(picker).toBeEnabled()
  expect(await video.getAttribute('src')).toBe(relay)
  await page.setViewportSize({ width: 768, height: 1024 })
  await expect(app).toHaveAttribute('data-form-factor', 'tablet')
  await picker.click()
  await expect(cast).toHaveAttribute('data-active', '')
  await expect(label).toBeVisible()
  await page.setViewportSize({ width: 1024, height: 768 })
  await expect(cast).toHaveAttribute('data-active', '')
  await expect(video).toHaveAttribute('src', relay)
  await video.evaluate((v: HTMLVideoElement) => {
    Reflect.set(v, 'webkitCurrentPlaybackTargetIsWireless', false)
    v.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged'))
  })
  await expect(video).toHaveAttribute('src', /\/__lumi\/seg\/test-token\?/)
  await expect.poll(() => actions.join(',')).toBe('prepare,stop')
})

const expectSettingsReady = (page: Page) => expect(page.locator('.app[data-form-factor="phone"] .page__title')).toHaveText('设置')

const openSettings = async (page: Page) => {
  await page.goto(origin + '/#/settings')
  await expectSettingsReady(page)
}

test('a new install reads the bundled source manifest during a CDN outage', async ({ page, browserName }) => {
  const { failures, files } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  failures.sourceManifest = true
  const bundled = JSON.parse(readFileSync(join('dist-mobile', 'resources', 'play-sources.json'), 'utf8')) as {
    sources: { enabled: boolean; name: string }[]
  }
  await openSettings(page)
  const names = await page.evaluate(() => window.lumi.routes.builtInSources())
  expect(names).toEqual(bundled.sources.filter(source => source.enabled).map(source => source.name))
  expect(files.has('default-sources-v1')).toBe(false)
})

test('mobile can play a custom source on first launch with the default manifest unavailable', async ({ page, browserName }) => {
  const { failures, files, requests, customCatalogue } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  failures.sourceManifest = true
  failures.bundledManifest = true
  await openSettings(page)
  const names = () => page.evaluate(() => window.lumi.routes.builtInSources())
  await expect(names()).rejects.toThrow(extra.defaultSourcesUnavailable)
  expect(files.has('default-sources-v1')).toBe(false)

  await page.evaluate(async () => {
    const routes = window.lumi.routes
    const snapshot = await routes.add('自定义测试线路', 'https://custom.catalog.example.org/repo.json')
    await routes.setEnabled(snapshot.routes[0]!.id, true)
  })
  const playback = () => page.evaluate(id => window.lumi.data.playback(id, 1), work)
  customCatalogue.empty = true
  await expect(playback()).rejects.toThrow(extra.defaultSourcesUnavailable)

  customCatalogue.empty = false
  await page.evaluate(() => window.lumi.routes.setEnabled(null, false))
  const defaultRequests = requests.filter(host => host === 'raw.githubusercontent.com').length
  expect(await playback()).toMatchObject({ format: 'hls', builtIn: false })
  expect(requests.filter(host => host === 'raw.githubusercontent.com')).toHaveLength(defaultRequests)

  failures.sourceManifest = false
  await page.reload()
  await expectSettingsReady(page)
  expect(await names()).toEqual(['a', 'b', 'c'])
  expect(files.has('default-sources-v1')).toBe(true)
  failures.sourceManifest = true
  await page.reload()
  await expectSettingsReady(page)
  expect(await names()).toEqual(['a', 'b', 'c'])
})

test('mobile plays an imported episode during the download and can retry an incomplete catalogue', async ({ page, browserName }) => {
  const host = await videoHost()
  const origin = host.origin
  page.once('close', host.close)
  const { sources, failures } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android', origin)
  failures.bundledManifest = true
  await page.route(`${origin}/__lumi/seg/test-token?*`, route => route.continue())
  const customApi = 'https://series.catalog.example.org/vod'
  const download = gate()
  let outage = true
  let downloads = 0
  await page.route(origin + '/__lumi/fetch', async route => {
    const upstream = new URL(route.request().postDataJSON().url)
    if (upstream.hostname === 'raw.githubusercontent.com') {
      if (++downloads === 1) await download.wait
      return outage ? route.fulfill({ status: 503 }) : route.fallback()
    }
    if (upstream.hostname.endsWith('douban.com') && upstream.pathname.endsWith('/1001')) {
      return route.fulfill({ json: { id: '1001', type: 'tv', title: '回归剧集', year: '2023' } })
    }
    const api = upstream.origin + upstream.pathname
    const builtIn = sources.some(source => source.api === api)
    if (builtIn || customApi === api) {
      const episodes = ['第1集$https://media.example.org/1.mp4']
      if (builtIn) episodes.push('第2集$https://media.example.org/2.mp4')
      return route.fulfill({ json: { list: [{ vod_id: 1, vod_name: '回归剧集', vod_year: '2023',
        type_name: '电视剧', vod_play_from: 'mp4', vod_play_url: episodes.join('#') }] } })
    }
    return route.fallback()
  })
  await page.goto(origin + '/#/settings')
  await expectSettingsReady(page)
  await page.evaluate(async api => {
    const { routes } = await window.lumi.routes.add('Series', JSON.stringify({ sites: [{ name: 'Series', type: 1, api }] }))
    await window.lumi.routes.setEnabled(routes[0]!.id, true)
  }, customApi)

  let early: boolean | undefined
  const first = page.evaluate(id => window.lumi.data.playback(id, 1), work).then(result => { early = result.builtIn })
  try {
    await Promise.all([expect.poll(() => early, { timeout: 4_000 }).toBe(false), first])
    expect(downloads).toBe(1)
  } finally { download.open() }

  const availability = () => page.evaluate(id => window.lumi.data.availability(id, 2), work)
  await expect(availability()).rejects.toThrow(extra.defaultSourcesUnavailable)
  await expect(page.evaluate(id => window.lumi.data.sources(id, 2), work)).rejects.toThrow(extra.defaultSourcesUnavailable)
  await page.evaluate(id => { location.hash = '#/play/' + id + '/2' }, work)
  const error = page.locator('.player__error')
  await expect(error.getByText(extra.defaultSourcesUnavailable, { exact: true })).toBeVisible()

  outage = false
  await expect.poll(() => availability().catch(() => null), { timeout: 12_000, intervals: [500] }).toMatchObject({ episodes: 2 })
  await error.getByRole('button', { name: '重试' }).click()
  const video = page.locator('video')
  await expect(video).toHaveAttribute('src', new RegExp(Buffer.from('https://media.example.org/2.mp4').toString('base64url')), { timeout: 12_000 })
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState), { timeout: 12_000 }).toBeGreaterThan(0)
  expect(downloads).toBe(2)
})

test('mobile keeps imported HLS filtering independent of the default manifest', async ({ page, browserName }) => {
  const { sources, playlist } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const customApi = 'https://custom-hls.catalog.example.org/vod'
  const media = 'https://media.example.org/episode.m3u8'
  playlist.manifests.set(media, ['#EXTM3U', '#EXT-X-TARGETDURATION:10',
    ...Array.from({ length: 10 }, (_, i) => `#EXTINF:10,\ncore/${i}.ts`),
    '#EXT-X-DISCONTINUITY', '#EXTINF:10,', 'other/end.ts', '#EXT-X-ENDLIST'].join('\n'))
  await page.route(origin + '/__lumi/fetch', route => {
    const upstream = new URL(route.request().postDataJSON().url)
    if (upstream.hostname === 'raw.githubusercontent.com') {
      return route.fulfill({ json: { version: bundledRules.version + 2, verifiedAt: '2026-12-09', maxDropRatio: 0.15, foreignBlockMaxSeconds: 0, sources: sources.slice(0, 1) } })
    }
    if ([customApi, sources[0]!.api].includes(upstream.origin + upstream.pathname)) {
      return route.fulfill({ json: { list: [{ vod_id: 1, vod_name: '回归影片', vod_year: '2023',
        type_name: '电影', vod_play_from: 'fixture', vod_play_url: '正片$' + media }] } })
    }
    return route.fallback()
  })
  await openSettings(page)
  const importedKey = await page.evaluate(async ({ id, api }) => {
    const { routes } = await window.lumi.routes.add('HLS', JSON.stringify({ sites: [{ name: 'HLS', type: 1, api }] }))
    await window.lumi.routes.setEnabled(routes[0]!.id, true)
    return (await window.lumi.data.sources(id, 1)).list.find(source => source.name === 'HLS')!.key
  }, { id: work, api: customApi })
  const manifest = (from: string) => page.evaluate(async ({ id, from }) => {
    const playback = await window.lumi.data.playbackFrom(id, 1, from)
    return { seconds: playback.duration, text: await (await fetch(playback.url)).text() }
  }, { id: work, from })
  const mixed = await manifest(importedKey)
  expect(mixed.seconds).toBe(100)
  expect(mixed.text.match(/^#EXTINF:/gm)).toHaveLength(10)
  expect((await manifest('a')).seconds).toBe(110)
  await page.evaluate(() => window.lumi.routes.setEnabled(null, false))
  expect(await manifest(importedKey)).toEqual(mixed)
})

test('mobile imports a TVBox repository together with a CMS portal and opens the XML source', async ({ page, browserName }) => {
  const { files, playlist } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const input = 'https://custom.catalog.example.org/repo.json\nportal.example.org'
  await openSettings(page)
  await page.getByRole('button', { name: extra.routeManage, exact: true }).click()
  const settings = page.getByRole('dialog', { name: extra.routeManageTitle })
  await settings.getByRole('button', { name: extra.customRouteAdd, exact: true }).click()
  const form = page.getByRole('dialog', { name: extra.customRouteAddTitle })
  await form.getByLabel(extra.customRouteName).fill('混合线路')
  await form.getByLabel(extra.customRouteConfig).fill(input)
  await form.getByRole('button', { name: extra.customRouteAdd, exact: true }).click()
  await settings.getByRole('button', { name: '启用「混合线路」' }).click()
  await expect(settings.getByRole('button', { name: '禁用「混合线路」' })).toBeVisible()
  await settings.getByRole('button', { name: '禁用「默认线路」' }).click()
  await expect(settings.getByRole('button', { name: '启用「默认线路」' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('button', { name: extra.routeManage, exact: true })).toBeVisible()
  const { list } = await page.evaluate(id => window.lumi.data.sources(id, 1), work)
  expect(list.map(row => row.name).sort()).toEqual(['xml.example.org', '仓库 HTTP 片源'])
  const source = list.find(row => row.name === 'xml.example.org')!
  const playback = await page.evaluate(({ id, key }) => window.lumi.data.playbackFrom(id, 1, key), { id: work, key: source.key })
  expect(playback).toMatchObject({ sourceKey: source.key, format: 'hls' })
  const segment = new URL(playlist.contents.split('\n').find(line => line.startsWith(origin))!)
  expect(Buffer.from(segment.searchParams.get('u')!, 'base64url').toString('utf8')).toBe('https://xml.example.org/video.ts')
  expect(segment.searchParams.get('public')).toBe('1')
  expect(JSON.parse(files.get('custom-routes')!)).toMatchObject({ routes: [{ configText: input, enabled: true }] })
})

test('mobile startup skips sources that return a catalogue and playlist but cannot deliver media', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const probed: string[] = []
  await page.route(origin + '/__lumi/seg/test-token?*', route => {
    const url = new URL(route.request().url())
    const media = new URL(Buffer.from(url.searchParams.get('u')!, 'base64url').toString())
    probed.push(media.pathname)
    return media.pathname === '/c.mp4'
      ? route.fulfill({ body: castVideo, contentType: 'video/mp4' })
      : route.fulfill({ status: 503, body: 'Unavailable' })
  })
  await openSettings(page)
  const chosen = await page.evaluate(id => window.lumi.data.playback(id, 1), work)
  expect(chosen.sourceKey).toBe('c')
  expect(probed).toEqual(expect.arrayContaining(['/a.mp4', '/c.mp4']))
})

test('mobile startup keeps trying after six failed lines and reuses the successful probe', async ({ page, browserName }) => {
  const { sources } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  sources.splice(0, sources.length, ...Array.from({ length: 7 }, (_, i) => {
    const key = 's' + (i + 1)
    return { key, name: key, api: 'https://' + key + '.fixture.example.org/vod', enabled: true,
      priority: i + 1, adPaths: [], fingerprints: [] }
  }))
  const probes: string[] = []
  await page.route('**/__lumi/seg/**', route => {
    const url = new URL(route.request().url())
    const upstream = new URL(Buffer.from(url.searchParams.get('u')!, 'base64url').toString())
    probes.push(upstream.pathname)
    return upstream.pathname === '/s7.mp4'
      ? route.fulfill({ body: castVideo, contentType: 'video/mp4' })
      : route.fulfill({ status: 503 })
  })
  await openSettings(page)
  const result = await page.evaluate(async id => {
    const { list } = await window.lumi.data.sources(id, 1)
    const results = await Promise.all([window.lumi.data.playback(id, 1), window.lumi.data.playback(id, 1)])
    const reused = await window.lumi.data.playback(id, 1)
    return { count: list.length, keys: [...results, reused].map(playback => playback.sourceKey) }
  }, work)
  expect(result).toEqual({ count: 7, keys: ['s7', 's7', 's7'] })
  expect(probes).toHaveLength(7)
})

test('a slow default catalogue cannot block playback or change the requested episode', async ({ page, browserName }) => {
  const { sources } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  sources.pop()
  const slow = gate()
  const entered = gate()
  await page.route(origin + '/__lumi/fetch', async route => {
    const url = new URL((route.request().postDataJSON() as { url: string }).url)
    if (url.pathname.endsWith('/1001')) {
      return route.fulfill({ json: { id: '1001', title: '回归影片', type: 'tv', year: '2023', episodes_count: 3 } })
    }
    if (url.hostname.endsWith('.fixture.example.org') && url.pathname === '/vod') {
      const key = url.hostname[0]
      const numbers = key === 'b' ? ['第3集上', '第2集', '第1集'] : ['第1集', '第2集', '第3集']
      if (key === 'a') { entered.open(); await slow.wait }
      const entries = numbers.map(name => name + '$https://media.fixture.example.org/' + key + name[1] + '.mp4')
      return route.fulfill({ json: { list: [{ vod_id: '1', vod_name: '回归影片', vod_year: '2023',
        type_name: '电视剧', vod_play_from: 'fixture', vod_play_url: entries.join('#') }] } })
    }
    return route.fallback()
  })
  await openSettings(page)
  let url: string | undefined
  const pending = page.evaluate(id => window.lumi.data.playback(id, 1), work)
    .then(result => {
      url = Buffer.from(new URL(result.url).searchParams.get('u')!, 'base64url').toString()
    })
  try {
    await entered.wait
    await expect.poll(() => url, { timeout: 5_000 }).toBe('https://media.fixture.example.org/b1.mp4')
  } finally { slow.open(); await pending }
})

test('mobile explicit retry reloads a catalogue after its upstream recovers', async ({ page, browserName }) => {
  const host = await videoHost()
  page.once('close', host.close)
  const origin = host.origin
  const { sources } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android', origin)
  await page.setViewportSize({ width: 320, height: 600 })
  await page.route(`${origin}/__lumi/seg/test-token?*`, route => route.continue())
  sources.splice(1)
  let unavailable = true
  let catalogueReads = 0
  await page.route(origin + '/__lumi/fetch', route => {
    const url = new URL((route.request().postDataJSON() as { url: string }).url)
    if (url.hostname === 'a.fixture.example.org') {
      catalogueReads++
      if (unavailable) return route.fulfill({ status: 503 })
    }
    return route.fallback()
  })
  await page.goto(origin + '/#/detail/' + work)
  const error = page.locator('.player__error')
  await expect(error.getByText(extra.sourcesUnreachable, { exact: true })).toBeVisible()
  const before = catalogueReads
  unavailable = false
  await error.getByRole('button', { name: '重试', exact: true }).click()
  const video = page.locator('video')
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState), { timeout: 12_000 }).toBeGreaterThanOrEqual(2)
  if (await video.evaluate((element: HTMLVideoElement) => element.paused)) await page.locator('.player__bigplay').tap()
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime), { timeout: 12_000 }).toBeGreaterThan(0)
  expect(catalogueReads).toBeGreaterThan(before)
})

test('Android recovers an imported JAR line when its first native media probe fails', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Android native JAR transport')
  const host = await videoHost()
  page.once('close', host.close)
  const origin = host.origin
  await mobileFixture(page, 'android', origin)
  let players = 0
  let probes = 0
  await page.route(origin + '/__lumi/spider/*', route => {
    const { call } = route.request().postDataJSON() as { call?: { action: string } }
    if (!call) return route.fulfill({ json: {} })
    const player = call.action === 'player'
    if (player) players++
    const row = { vod_id: 'native-film', vod_name: '回归影片', vod_year: '2023', type_name: '电影',
      ...(call.action === 'detail' ? { vod_play_from: 'native', vod_play_url: '正片$opaque-native-id' } : {}) }
    return route.fulfill({ json: { nativeMedia: player, text: JSON.stringify(player
      ? { url: '/__lumi/spider/media/12345678-1234-1234-1234-123456789abc', type: 'mp4', parse: 0 }
      : { list: [row] }) } })
  })
  await page.route(origin + '/__lumi/seg/test-token?*', route => {
    if (++probes === 1) return route.fulfill({ status: 502 })
    return route.continue()
  })
  await page.goto(origin + '/#/settings')
  await expectSettingsReady(page)
  await page.evaluate(async () => {
    const result = await window.lumi.routes.add('Native', JSON.stringify({ spider: 'https://box.fixture.example.org/plugin.jar',
      sites: [{ key: 'native', name: 'Native', type: 3, api: 'csp_Native' }] }))
    await window.lumi.routes.setEnabled(result.routes[0]!.id, true)
    await window.lumi.routes.setEnabled(null, false)
    location.hash = '#/detail/db-1001'
  })
  await expect.poll(() => page.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime), { timeout: 12_000 }).toBeGreaterThan(0)
  expect(players).toBeGreaterThan(1)
  expect(probes).toBeGreaterThan(1)
  await expect(page.locator('.player__error')).toBeHidden()
})

test('mobile startup gives a playable higher quality source time to match the requested quality', async ({ page, browserName }) => {
  const { playlist } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const media = 'https://media.fixture.example.org'
  playlist.manifests.set(media + '/b.m3u8', [
    '#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1920x1080', 'b-hd.m3u8',
  ].join('\n'))
  playlist.manifests.set(media + '/b-hd.m3u8', '#EXTM3U\n#EXT-X-TARGETDURATION:30\n#EXTINF:30,\nb-hd.mp4\n#EXT-X-ENDLIST\n')
  await page.route(origin + '/__lumi/seg/test-token?*', async route => {
    const url = new URL(route.request().url())
    const upstream = new URL(Buffer.from(url.searchParams.get('u')!, 'base64url').toString())
    if (upstream.pathname === '/b-hd.mp4') await new Promise(resolve => setTimeout(resolve, 120))
    await route.fulfill({ body: castVideo, contentType: 'video/mp4' })
  })
  await openSettings(page)
  const chosen = await page.evaluate(id => window.lumi.data.playback(id, 1), work)
  expect(chosen).toMatchObject({ sourceKey: 'b', quality: '1080P' })
})

test('mobile startup falls back when a successful HLS video probe has no audio playlist', async ({ page, browserName }) => {
  const { playlist } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const media = 'https://media.fixture.example.org'
  const audioRequests: string[] = []
  playlist.manifests.set(media + '/b.m3u8', [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Stereo",DEFAULT=YES,AUTOSELECT=YES,URI="missing-audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080,AUDIO="a"',
    'video/list.m3u8',
  ].join('\n'))
  playlist.manifests.set(media + '/video/list.m3u8', '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nfast.ts\n#EXT-X-ENDLIST\n')
  page.on('request', request => {
    if (request.url() !== origin + '/__lumi/fetch') return
    const { url } = request.postDataJSON() as { url: string }
    if (url === media + '/missing-audio.m3u8') audioRequests.push(url)
  })
  await page.route('**/__lumi/seg/**', async route => {
    const url = new URL(route.request().url())
    const upstream = new URL(Buffer.from(url.searchParams.get('u')!, 'base64url').toString())
    if (upstream.pathname === '/a.mp4') return route.fulfill({ status: 404 })
    if (upstream.pathname === '/fast.ts') return route.fulfill({ body: Buffer.alloc(1880, 0x47), contentType: 'video/mp2t' })
    if (upstream.pathname === '/c.mp4') await new Promise(resolve => setTimeout(resolve, 800))
    return route.fulfill({ body: castVideo, contentType: 'video/mp4' })
  })
  await openSettings(page)
  const chosen = await page.evaluate(id => window.lumi.data.playback(id, 1), work)
  expect(chosen).toMatchObject({ sourceKey: 'c', format: 'mp4' })
  expect(audioRequests).toHaveLength(1)
})

test('relative CMS media uses the redirected response that supplied its playback fields', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const originApi = 'https://redirect.example.org'
  const cases = [
    { path: '/search-only', expected: 'https://search.example.org/catalog/search.mp4' },
    { path: '/metadata-detail', expected: 'https://search.example.org/catalog/search.mp4' },
    { path: '/playback-detail', expected: 'https://detail.example.org/videos/detail.mp4' },
  ]
  const details: string[] = []
  await page.route(origin + '/__lumi/fetch', route => {
    const upstream = new URL((route.request().postDataJSON() as { url: string }).url)
    if (upstream.origin !== originApi) return route.fallback()
    const isDetail = upstream.searchParams.has('ids')
    if (isDetail) details.push(upstream.pathname)
    const row = { vod_id: '1', vod_name: '回归影片' }
    const playback = isDetail && upstream.pathname === '/playback-detail'
      ? { vod_play_from: 'detail', vod_play_url: '正片$detail.mp4' }
      : isDetail ? { vod_play_from: 'unused', vod_play_url: '' }
      : { vod_play_from: 'search', vod_play_url: '正片$search.mp4' }
    const metadata = isDetail || upstream.pathname === '/search-only' ? { vod_year: '2023' } : {}
    return route.fulfill({
      headers: { 'X-Upstream-Url': isDetail ? 'https://detail.example.org/videos/cms.php' : 'https://search.example.org/catalog/cms.php' },
      json: { list: [{ ...row, ...metadata, ...playback }] },
    })
  })
  await openSettings(page)
  const actual = await page.evaluate(async ({ id, api, paths }) => {
    const config = JSON.stringify({ sites: paths.map(path => ({ name: path, type: 1, api: api + path })) })
    const { routes: [route] } = await window.lumi.routes.add('重定向回归', config)
    await window.lumi.routes.setEnabled(route!.id, true)
    await window.lumi.routes.setEnabled(null, false)
    const { list } = await window.lumi.data.sources(id, 1)
    const urls: string[] = []
    for (const path of paths) {
      const source = list.find(value => value.name === path)!
      const chosen = await window.lumi.data.playbackFrom(id, 1, source.key)
      urls.push(new URL(chosen.url).searchParams.get('u')!)
    }
    return urls
  }, { id: work, api: originApi, paths: cases.map(value => value.path) })
  expect(actual.map(value => Buffer.from(value, 'base64url').toString())).toEqual(cases.map(value => value.expected))
  expect([...new Set(details)].sort()).toEqual(['/metadata-detail', '/playback-detail'])
})

test('built-in HLS preserves the chosen variant with its separate audio playlist', async ({ page, browserName }) => {
  const { playlist } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const source = 'https://media.fixture.example.org'
  playlist.manifests.set(source + '/b.m3u8', [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Stereo",DEFAULT=YES,AUTOSELECT=YES,URI="audio/list.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720,AUDIO="a"',
    'video/list.m3u8',
  ].join('\n'))
  const mediaPlaylist = (segment: string) => ['#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXTINF:10,', segment, '#EXT-X-ENDLIST'].join('\n')
  playlist.manifests.set(source + '/audio/list.m3u8', mediaPlaylist('segment.aac'))
  playlist.manifests.set(source + '/video/list.m3u8', mediaPlaylist('segment.ts'))

  await openSettings(page)
  const resolved = await page.evaluate(async id => {
    const playback = await window.lumi.data.playbackFrom(id, 1, 'b')
    const master = await (await fetch(playback.url)).text()
    const children = [...master.matchAll(/(?:URI="|^)(http[^\s"]+)/gm)]
      .map(match => match[1]!).filter(url => url.includes('/__lumi/playlist/'))
    return { master, children: await Promise.all(children.map(async url => (await fetch(url)).text())) }
  }, work)
  expect(resolved.master).toContain('AUDIO="a"')
  const upstream = resolved.children.map(body => {
    const mediaUrl = new URL(body.split('\n').find(line => line.startsWith(origin))!)
    expect(mediaUrl.searchParams.get('public')).toBe('1')
    expect(Buffer.from(mediaUrl.searchParams.get('r')!, 'base64url').toString()).toBe('https://b.fixture.example.org/')
    return Buffer.from(mediaUrl.searchParams.get('u')!, 'base64url').toString()
  })
  expect(upstream).toEqual([source + '/audio/segment.aac', source + '/video/segment.ts'])
})

test('custom HLS preserves the chosen variant with its audio and subtitle playlists', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await openSettings(page)
  const playlists = await page.evaluate(async id => {
    const config = JSON.stringify({ sites: [{ name: '独立音轨', type: 4, api: 'https://custom.catalog.example.org/split-vod' }] })
    const { routes } = await window.lumi.routes.add('独立音轨线路', config)
    await window.lumi.routes.setEnabled(routes[0]!.id, true)
    const { list } = await window.lumi.data.sources(id, 1)
    const source = list.find(source => source.name === '独立音轨')!
    const playback = await window.lumi.data.playbackFrom(id, 1, source.key)
    const master = await (await fetch(playback.url)).text()
    const resources = [...master.matchAll(/(?:URI="|^)(http[^\s"]+)/gm)].map(match => match[1]!)
    return { master, children: await Promise.all(resources.map(async url => (await fetch(url)).text())) }
  }, work)
  expect(playlists.master).toContain('AUDIO="a",SUBTITLES="s"')
  expect(playlists.master).toContain('NAME="普通话, 立体声"')
  expect(playlists.master).not.toContain('GROUP-ID="other"')
  const upstream = playlists.children.map(body => {
    const mediaUrl = new URL(body.split('\n').find(line => line.startsWith(origin))!)
    expect(mediaUrl.searchParams.get('public')).toBe('1')
    expect(Buffer.from(mediaUrl.searchParams.get('r')!, 'base64url').toString()).toBe('https://player.example.org/')
    return Buffer.from(mediaUrl.searchParams.get('u')!, 'base64url').toString()
  })
  expect(upstream).toEqual([
    'https://custom.catalog.example.org/stream/audio/audio.aac',
    'https://custom.catalog.example.org/stream/captions.vtt',
    'https://custom.catalog.example.org/stream/video/video.m4s',
  ])
})

test('mobile custom routes coexist with built-in sources and keep independent settings across reload', async ({ page, browserName }) => {
  const { playlist, requests, files } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const manage = page.getByRole('button', { name: extra.routeManage, exact: true })
  await page.goto(origin + '/#/')
  await expect(manage).toHaveCount(0)
  await openSettings(page)
  await expect(page.getByText(extra.customRouteBuiltIn, { exact: true })).toHaveCount(0)
  await manage.click()
  const settings = page.getByRole('dialog', { name: extra.routeManageTitle })
  const dialog = page.getByRole('dialog', { name: extra.customRouteAddTitle })
  const detail = page.getByRole('dialog', { name: extra.customRouteDetail })
  const editor = page.getByRole('dialog', { name: extra.customRouteEditTitle })
  const inspect = (name: string) => settings.getByRole('button', { name: '查看「' + name + '」' }).click()
  const openForm = () => settings.getByRole('button', { name: extra.customRouteAdd, exact: true }).click()
  const submit = () => dialog.getByRole('button', { name: extra.customRouteAdd, exact: true }).click()
  const input = dialog.getByLabel(extra.customRouteConfig)
  const siteConfig = (site: string, path: string) => JSON.stringify({
    sites: [{ name: site, type: 4, api: 'https://custom.catalog.example.org/' + path }],
  })
  const addSite = async (name: string, site: string, path: string) => {
    await dialog.getByLabel(extra.customRouteName).fill(name)
    await input.fill(siteConfig(site, path))
    await submit()
    await expect(settings).toBeVisible()
    await settings.getByRole('button', { name: '启用「' + name + '」' }).click()
    await expect(settings.getByRole('button', { name: '禁用「' + name + '」' })).toBeVisible()
  }
  const sources = () => page.evaluate(id => window.lumi.data.sources(id, 1), work)
  await openForm()
  await input.fill('invalid')
  await submit()
  await expect(dialog.getByRole('alert')).toHaveText(extra.customRouteFormat)
  await addSite('手机自定义', 'HTTP 回归站点', 'vod')
  await openForm()
  await addSite('备用线路', '备用站点', 'secondary-vod')
  await inspect('备用线路')
  await expect(detail.getByLabel(extra.customRouteConfig)).toHaveValue(siteConfig('备用站点', 'secondary-vod'))
  await detail.getByRole('button', { name: extra.customRouteEdit }).click()
  const replacement = siteConfig('编辑后站点', 'replacement-vod')
  await editor.getByLabel(extra.customRouteConfig).fill(replacement)
  await editor.getByRole('button', { name: extra.customRouteSave }).click()
  await expect(detail.getByLabel(extra.customRouteConfig)).toHaveValue(replacement)
  await page.reload()
  await manage.click()
  await expect(settings.getByRole('button', { name: '禁用「手机自定义」' })).toBeVisible()
  await expect(settings.getByRole('button', { name: '禁用「备用线路」' })).toBeVisible()
  await expect(settings.getByRole('button', { name: '禁用「默认线路」' })).toBeVisible()
  const mixed = await sources()
  expect(mixed.list.map(entry => entry.name).sort()).toEqual(['a', 'b', 'c', 'HTTP 回归站点', '编辑后站点'].sort())
  const customKey = mixed.list.find(entry => entry.name === 'HTTP 回归站点')!.key
  expect(await page.evaluate(async ({ id, source }) => {
    const playback = await window.lumi.data.playbackFrom(id, 1, source)
    return { format: playback.format, sourceKey: playback.sourceKey, body: await (await fetch(playback.url)).text() }
  }, { id: work, source: customKey })).toEqual({ format: 'hls', sourceKey: customKey, body: playlist.contents })
  expect(playlist.contents.match(/\/seg\/test-token\?.*?&public=1/g)).toHaveLength(2)
  for (const match of playlist.contents.matchAll(/http[^\s"]+/g)) {
    const media = new URL(match[0])
    const decode = (key: string) => Buffer.from(media.searchParams.get(key)!, 'base64url').toString('utf8')
    expect(decode('r')).toBe('https://player.example.org/')
    expect(decode('a')).toBe('LumiFixture/2.0')
    expect(decode('accept')).toBe('video/*')
  }

  const proposal = await page.evaluate(({ id, from }) => window.lumi.data.prepareSwitch(id, 1, { quality: '1080P', from }), { id: work, from: customKey })
  await settings.getByRole('button', { name: '禁用「默认线路」' }).click()
  await expect(settings.getByRole('button', { name: '启用「默认线路」' })).toBeVisible()
  expect(await page.evaluate(({ id, selectionId }) => window.lumi.data.acceptSwitch(id, 1, selectionId!), { id: work, selectionId: proposal.selectionId })).toBe(false)
  const callsBeforeCustomOnly = requests.length
  expect((await sources()).list.map(entry => entry.name).sort()).toEqual(['HTTP 回归站点', '编辑后站点'].sort())
  expect(requests.slice(callsBeforeCustomOnly).filter(host => host.endsWith('.fixture.example.org'))).toEqual([])
  await settings.getByRole('button', { name: '禁用「手机自定义」' }).click()
  await expect(settings.getByRole('button', { name: '启用「手机自定义」' })).toBeVisible()
  expect((await sources()).list.map(entry => entry.name)).toEqual(['编辑后站点'])
  await expect(page.evaluate(({ id, source }) => window.lumi.data.playbackFrom(id, 1, source), { id: work, source: customKey })).rejects.toThrow(extra.noEpisode)
  await settings.getByRole('button', { name: '禁用「备用线路」' }).click()
  await expect(settings.getByRole('button', { name: '启用「备用线路」' })).toBeVisible()
  await expect(page.evaluate(id => window.lumi.data.playback(id, 1), work)).rejects.toThrow(extra.customRouteNoneEnabled)
  await settings.getByRole('button', { name: '启用「默认线路」' }).click()
  await expect(settings.getByRole('button', { name: '禁用「默认线路」' })).toBeVisible()
  expect((await sources()).list.map(entry => entry.key).sort()).toEqual(['a', 'b', 'c'])

  await inspect('手机自定义')
  const remove = () => detail.getByRole('button', { name: extra.customRouteRemoveShort }).click()
  const deletion = page.getByRole('dialog', { name: extra.customRouteRemove })
  await remove()
  await deletion.getByRole('button', { name: '取消' }).click()
  await expect(detail.getByRole('heading', { name: '手机自定义' })).toBeVisible()
  await remove()
  await deletion.getByRole('button', { name: extra.customRouteRemoveShort }).click()
  await expect(settings).toBeVisible()
  await expect(settings.getByText('手机自定义')).toHaveCount(0)
  expect(JSON.parse(files.get('custom-routes')!)).toMatchObject({ builtInEnabled: true, routes: [{ name: '备用线路', enabled: false }] })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  await page.setViewportSize({ width: 1024, height: 768 })
  await expect(page.locator('.app')).toHaveAttribute('data-form-factor', 'tablet')
  await openForm()
  await expect(input).toBeVisible()
  await expect(input).toHaveValue('')
  await page.keyboard.press('Escape')
  await expect(settings).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
  await expect(manage).toBeFocused()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1024)
})

test('the production mobile build opens and lays out settings without newer browser APIs', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'structuredClone')
    Reflect.deleteProperty(Array.prototype, 'at')
    Reflect.deleteProperty(Crypto.prototype, 'randomUUID')
    Reflect.deleteProperty(AbortSignal.prototype, 'throwIfAborted')
  })
  await openSettings(page)
  await expect(page.locator('.page__title')).toHaveCSS('font-size', '20px')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  expect(errors).toEqual([])
})

test('a failed storage write preserves prior state and concurrent successful writes survive reload', async ({ page, browserName }) => {
  const { files, failures } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  files.set(primary, JSON.stringify(initialUserState()))
  await openSettings(page)
  failures.write = true
  const failure = await page.evaluate(async () => {
    try {
      await window.lumi.user.dispatch({ type: 'settings', patch: { volume: 0.42 } })
      return null
    } catch (error) { return (error as Error).message }
  })
  expect(failure).toBe(extra.saveError)
  expect(await page.evaluate(async () => (await window.lumi.user.get()).settings.volume)).toBe(initialUserState().settings.volume)
  expect(JSON.parse(files.get(primary)!).settings.volume).toBe(initialUserState().settings.volume)

  failures.write = false
  await page.evaluate(async (id) => {
    const unsubscribe = window.lumi.user.subscribe(() => { throw new Error('Failing subscriber') })
    try {
      await Promise.all([
        window.lumi.user.dispatch({ type: 'favorite', id }),
        window.lumi.user.dispatch({ type: 'settings', patch: { volume: 0.42 } }),
      ])
    } finally { unsubscribe() }
  }, work)
  await page.reload()
  await expect(page.locator('.page__title')).toHaveText('设置')
  const restored = await page.evaluate(() => window.lumi.user.get())
  expect(restored.favorites).toEqual([work])
  expect(restored.settings.volume).toBe(0.42)
  expect(JSON.parse(files.get(backup)!).favorites).toEqual([work])
})

test('a storage read error offers retry and leaves valid persisted data untouched', async ({ page, browserName }) => {
  const { files, failures, writes } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  files.set(primary, JSON.stringify({ ...initialUserState(), favorites: [work] }))
  failures.read = true
  await page.goto(origin + '/#/settings')
  await expect(page.getByText(extra.stateCorrupt, { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: extra.restoreBackup })).toHaveCount(0)
  expect(writes).toEqual([])
  failures.read = false
  await page.getByRole('button', { name: /重试/ }).click()
  await expect(page.locator('.page__title')).toHaveText('设置')
  expect(await page.evaluate(async () => (await window.lumi.user.get()).favorites)).toEqual([work])
})

test('corrupt mobile state is archived when the viewer restores a backup', async ({ page, browserName }) => {
  const { files } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const corrupted = '{"favorites":'
  files.set(primary, corrupted)
  files.set(backup, JSON.stringify({ ...initialUserState(), favorites: [work] }))
  await page.goto(origin + '/#/settings')
  await page.getByRole('button', { name: extra.restoreBackup }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: extra.restoreBackup }).click()
  await expect(page.locator('.page__title')).toHaveText('设置')
  expect(JSON.parse(files.get(primary)!).favorites).toEqual([work])
  expect([...files.entries()].filter(([key]) => key.startsWith('user-state-corrupt-')).map(([, contents]) => contents)).toEqual([corrupted])
})

test('mobile switch alignment rejects a candidate with a suspect duration', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await openSettings(page)
  const verdict = await page.evaluate(workId => window.lumi.data.align({
    workId, episode: 1, position: 610, capability: 'frames', elapsedMs: 0,
    from: { sourceKey: 'a', duration: 2400, durationSource: 'hls-extinf' },
    to: { sourceKey: 'b', duration: 4800, durationSource: 'hls-extinf' },
  }), work)
  expect(verdict.durationJudge.verdict).toBe('suspect')
  expect(verdict.reason).toBe('duration-suspect')
  expect(verdict.verified).toBe(false)
  expect(verdict.offsetSeconds).toBeUndefined()
})

test('mobile danmu cancellation stops a request waiting for subject metadata', async ({ page, browserName }) => {
  const { subject, requests } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const metadata = gate()
  const requested = gate()
  subject.beforeRead = () => {
    requested.open()
    return metadata.wait
  }
  await openSettings(page)
  const danmu = page.evaluate(async id => {
    try {
      await window.lumi.danmu!.fetch({ id, episode: 1, requestKey: 'mobile-cancel' })
      return null
    } catch (error) { return (error as Error).name }
  }, work)
  await requested.wait
  try { await page.evaluate(() => window.lumi.danmu!.cancel('mobile-cancel')) }
  finally { metadata.open() }
  expect(await danmu).toBe('AbortError')
  expect(requests).toEqual(['m.douban.com'])
})

test('an older mobile playback response or switch proposal cannot overwrite an accepted source', async ({ page, browserName }) => {
  const { playlist } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await openSettings(page)
  const olderResponse = gate()
  const requested = gate()
  playlist.beforeRead = () => {
    requested.open()
    return olderResponse.wait
  }
  expect(await page.evaluate(async id => (await window.lumi.data.playbackFrom(id, 1, 'a')).sourceKey, work)).toBe('a')
  const older = page.evaluate(async id => (await window.lumi.data.playbackFrom(id, 1, 'b')).sourceKey, work)
  await requested.wait
  try {
    const result = await page.evaluate(async id => {
      const api = window.lumi.data
      const first = await api.prepareSwitch(id, 1, { from: 'c', quality: '1080P' })
      const beforeAccept = (await api.sources(id, 1)).current
      const latest = await api.prepareSwitch(id, 1, { from: 'c', quality: '1080P' })
      return {
        beforeAccept,
        rejected: await api.acceptSwitch(id, 1, first.selectionId!),
        accepted: await api.acceptSwitch(id, 1, latest.selectionId!),
      }
    }, work)
    expect(result).toEqual({ beforeAccept: 'a', rejected: false, accepted: true })
  } finally { olderResponse.open() }
  expect(await older).toBe('b')
  expect(await page.evaluate(async id => (await window.lumi.data.sources(id, 1)).current, work)).toBe('c')
})

test('mobile search distinguishes an outage, incomplete results and a successful empty search', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  let phase: 'offline' | 'fallback' | 'empty' = 'offline'
  await page.route(origin + '/__lumi/fetch', route => {
    const url = new URL((route.request().postDataJSON() as { url: string }).url)
    if (url.pathname.endsWith('/search/movie')) {
      return phase === 'empty' ? route.fulfill({ json: { items: [] } }) : route.fulfill({ status: 503 })
    }
    if (url.pathname === '/j/subject_suggest') {
      return phase === 'fallback' ? route.fulfill({ json: [{
        id: '1001', title: '回归影片', type: 'movie', url: 'https://movie.douban.com/subject/1001/',
      }] })
        : route.fulfill({ status: 503 })
    }
    return route.fallback()
  })
  await page.goto(origin + '/#/search?q=' + encodeURIComponent('回归影片'))
  const main = page.locator('main')
  await expect(main.getByRole('alert')).toContainText(extra.unavailable)
  phase = 'fallback'
  await main.getByRole('button', { name: '重试', exact: true }).click()
  await expect(main.getByRole('status')).toContainText(extra.partialSearch)
  await expect(main.getByRole('heading', { name: '回归影片', level: 2 })).toBeVisible()
  phase = 'empty'
  await main.getByRole('button', { name: '重试', exact: true }).click()
  await expect(main.getByText('没有找到相关内容')).toBeVisible()
  await expect(main.getByRole('button', { name: '重试', exact: true })).toHaveCount(0)
})

test('cancelling the mobile library leaves a shared subject request available to the detail page', async ({ page, browserName }) => {
  const { subject } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  const entered = gate()
  const release = gate()
  subject.beforeRead = async () => { entered.open(); await release.wait }
  await openSettings(page)
  const library = page.evaluate(id => window.lumi.data.libraryPage([id], undefined, 'library', false), work)
  await entered.wait
  const detail = page.evaluate(async id => {
    const result = window.lumi.data.subject(id)
    // The subject reader must subscribe to the outstanding request before the library leaves.
    await new Promise(resolve => setTimeout(resolve, 0))
    await window.lumi.data.cancelLibrary('library')
    return result
  }, work)
  try {
    await expect(library).resolves.toMatchObject({ items: [], failures: [] })
  } finally { release.open() }
  await expect(detail).resolves.toMatchObject({ id: work })
})

test('a missing favorite can be removed by ID and stays removed after reload', async ({ page, browserName }) => {
  const { files } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  files.set(primary, JSON.stringify({ ...initialUserState(), favorites: ['db-9999'] }))
  await page.goto(origin + '/#/me')
  const main = page.locator('main')
  await main.getByRole('button', { name: '取消收藏', exact: true }).click()
  await expect(main.getByText('还没有收藏')).toBeVisible()
  await page.reload()
  await expect(main.getByText('还没有收藏')).toBeVisible()
  expect(JSON.parse(files.get(primary)!).favorites).toEqual([])
})

test('changing channel sort loads the new query without URLSearchParams.size', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await page.addInitScript(() => { Reflect.deleteProperty(URLSearchParams.prototype, 'size') })
  await page.route(origin + '/__lumi/fetch', route => {
    const url = new URL((route.request().postDataJSON() as { url: string }).url)
    if (!url.pathname.endsWith('/movie/recommend')) return route.fallback()
    const latest = url.searchParams.get('sort') === 'R'
    return route.fulfill({ json: { count: 30, total: 1, items: [{
      id: latest ? '5011' : '5010', title: latest ? '最新测试片' : '最热测试片', type: 'movie', genres: ['剧情'], year: 2023,
    }] } })
  })
  await page.goto(origin + '/#/channel/movie')
  await expect(page.getByText('最热测试片', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: '最新', exact: true }).click()
  await expect(page.getByText('最新测试片', { exact: true }).first()).toBeVisible()
})

test('phone channel filters stay within the viewport and scroll horizontally', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await page.goto(`${origin}/#/channel/movie`)
  const rows = page.locator('.filters__row:not(.filters__row--sort)')
  await expect(rows).toHaveCount(3)
  const metrics = await rows.evaluateAll(elements => elements.map(row => {
    const chips = row.querySelector<HTMLElement>('.filters__chips')!
    return {
      rowWidth: row.getBoundingClientRect().width,
      clientWidth: chips.clientWidth,
      scrollWidth: chips.scrollWidth,
    }
  }))
  for (const metric of metrics) {
    expect(metric.rowWidth).toBeLessThanOrEqual(390)
    expect(metric.scrollWidth).toBeGreaterThan(metric.clientWidth)
  }
})

test('Android filter rows respond to swipes, select revealed chips, and retain vertical page scrolling', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Android touch input uses Chromium CDP')
  await page.setViewportSize({ width: 360, height: 640 })
  await mobileFixture(page, 'android')
  await page.goto(`${origin}/#/channel/movie`)
  await page.getByRole('group', { name: '类型', exact: true }).getByRole('button', { name: '剧情', exact: true }).tap()
  await expect(page.getByRole('group', { name: '类型', exact: true }).getByRole('button', { name: '剧情', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('group', { name: '类型', exact: true }).getByRole('button', { name: '全部', exact: true }).tap()
  for (const name of ['类型', '地区', '年份']) {
    const row = page.getByRole('group', { name, exact: true })
    const chips = row.locator('.filters__chips')
    const box = (await chips.boundingBox())!
    const left = { x: box.x + 24, y: box.y + box.height / 2 }
    const right = { x: box.x + box.width - 28, y: left.y }
    await touchSwipe(page, right, left)
    await expect.poll(() => chips.evaluate(el => el.scrollLeft)).toBeGreaterThan(40)
    await chips.evaluate(el => new Promise<void>(resolve => {
      let previous = el.scrollLeft
      let still = 0
      const frame = () => {
        still = Math.abs(el.scrollLeft - previous) < 0.1 ? still + 1 : 0
        previous = el.scrollLeft
        if (still >= 4) resolve()
        else requestAnimationFrame(frame)
      }
      requestAnimationFrame(frame)
    }))
    const revealed = await chips.evaluate(el => {
      const bounds = el.getBoundingClientRect()
      const button = [...el.querySelectorAll('button')].find(button => {
        const rect = button.getBoundingClientRect()
        return rect.left > bounds.left + 4 && rect.right < bounds.right - 24 && button.textContent !== '全部'
      })!
      const rect = button.getBoundingClientRect()
      return { name: button.textContent!, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    })
    expect(await page.evaluate(point => document.elementFromPoint(point.x, point.y)?.textContent, revealed)).toBe(revealed.name)
    await page.touchscreen.tap(revealed.x, revealed.y)
    await expect(row.getByRole('button', { name: revealed.name, exact: true })).toHaveAttribute('aria-pressed', 'true')
    for (let pass = 0; pass < 4 && await chips.evaluate(el => el.scrollLeft) > 1; pass++) {
      await touchSwipe(page, left, right)
      await chips.evaluate(el => new Promise<void>(resolve => {
        let previous = el.scrollLeft
        let still = 0
        const frame = () => {
          still = Math.abs(el.scrollLeft - previous) < 0.1 ? still + 1 : 0
          previous = el.scrollLeft
          if (still >= 4) resolve()
          else requestAnimationFrame(frame)
        }
        requestAnimationFrame(frame)
      }))
    }
    await expect.poll(() => chips.evaluate(el => el.scrollLeft)).toBeLessThan(2)
    await row.getByRole('button', { name: '全部', exact: true }).tap()
  }
  await expect(page.getByRole('link', { name: /^频道影片 1(?:\s|$)/ })).toBeVisible()
  const viewport = page.locator('.scroll--page > .scroll__viewport')
  await touchSwipe(page, { x: 180, y: 430 }, { x: 180, y: 235 })
  await expect.poll(() => viewport.evaluate(el => el.scrollTop)).toBeGreaterThan(40)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360)
})

test('phone search suggestions stay above the channel tabs', async ({ page }) => {
  await mobileFixture(page, 'android')
  await page.goto(`${origin}/#/`)
  await page.locator('.field__input').click()
  await page.locator('.field__input').fill('回归')
  const first = page.locator('.suggest__item').first()
  await expect(first).toBeVisible()
  const overlap = await page.evaluate(() => {
    const item = document.querySelector('.suggest__item')!.getBoundingClientRect()
    const tabs = document.querySelector('.topbar__tabs')!.getBoundingClientRect()
    return { itemTop: item.top, tabsBottom: tabs.bottom }
  })
  expect(overlap.itemTop).toBeLessThan(overlap.tabsBottom)
  await first.click()
  await expect(page).toHaveURL(/#\/detail\/db-1001$/)
  await expect(page.locator('.mobile-watch')).toBeVisible()
})

test('phone search uses the full screen until the viewer returns to browsing', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await page.goto(origin + '/#/')
  const navigation = page.locator('.bottom-nav')
  const input = page.getByRole('combobox', { name: '搜索' })
  const panel = page.locator('.search__panel')
  const back = page.locator('.topbar__back')
  await expect(navigation).toBeVisible()
  await input.tap()
  await expect(panel).toHaveAttribute('data-open', '')
  await expect(navigation).toHaveCount(0)
  await expect(panel).toHaveCSS('bottom', '0px')
  await expect(input).toHaveCSS('font-size', '16px')
  await expect(input).toHaveAttribute('type', 'text')
  await expect(input).toHaveAttribute('enterkeyhint', 'search')
  await back.tap()
  await expect(page).toHaveURL(origin + '/#/')
  await expect(navigation).toBeVisible()
  await input.tap()
  await input.fill('回归影片')
  await expect(panel.getByRole('option').first()).toBeVisible()
  await expect(navigation).toHaveCount(0)
  await page.getByRole('button', { name: '清除', exact: true }).tap()
  await expect(input).toHaveValue('')
  await input.fill('回归影片')
  await input.press('Enter')
  await expect(page.locator('.feature__title')).toHaveText('回归影片')
  await expect(navigation).toHaveCount(0)
  await back.tap()
  await expect(page).toHaveURL(/#\/$/)
  await expect(navigation).toBeVisible()
})

test('tablet search suggestions stay above the category tabs', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 })
  await mobileFixture(page, 'ipados')
  await page.goto(`${origin}/#/`)
  await page.locator('.field__input').click()
  await page.locator('.field__input').fill('回归')
  const first = page.locator('.suggest__item').first()
  await expect(first).toBeVisible()
  const overlap = await page.evaluate(() => {
    const item = document.querySelector('.suggest__item')!.getBoundingClientRect()
    const tabs = document.querySelector('.tablet-categories')!.getBoundingClientRect()
    return { itemTop: item.top, tabsBottom: tabs.bottom }
  })
  expect(overlap.itemTop).toBeLessThan(overlap.tabsBottom)
  await first.click()
  await expect(page).toHaveURL(/#\/detail\/db-1001$/)
})

test('recent search chips truncate inside the phone search panel', async ({ page }) => {
  const long = '这是一个特别特别长的最近搜索词用来检查搜索面板中的标签是否会把布局撑破或者被直接裁剪掉'.repeat(2)
  const { files } = await mobileFixture(page, 'android')
  files.set('user-state', JSON.stringify({ favorites: [], history: [], searches: [long], settings: {} }))
  await page.goto(`${origin}/#/`)
  await page.locator('.field__input').click()
  const chip = page.locator('.search__chips .chip').first()
  await expect(chip).toBeVisible()
  const fits = await page.evaluate(() => {
    const chipRect = document.querySelector('.search__chips .chip')!.getBoundingClientRect()
    const panelRect = document.querySelector('.search__panel')!.getBoundingClientRect()
    return chipRect.width <= panelRect.width && chipRect.right <= panelRect.right
  })
  expect(fits).toBe(true)
})

test('phone landscape detail keeps the summary beside the player', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 667, height: 375 })
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await page.goto(`${origin}/#/detail/${work}`)
  await expect(page.locator('.mobile-watch')).toBeVisible()
  const metrics = await page.evaluate(() => {
    const stage = document.querySelector('.mobile-watch__stage')!.getBoundingClientRect()
    const body = document.querySelector('.mobile-watch__body')!.getBoundingClientRect()
    return { stageRight: stage.right, bodyLeft: body.left, bodyHeight: body.height, docWidth: document.documentElement.scrollWidth }
  })
  expect(metrics.bodyLeft).toBeGreaterThan(metrics.stageRight - 1)
  expect(metrics.bodyHeight).toBeGreaterThan(150)
  expect(metrics.docWidth).toBe(667)
})

test('live sources are configured in settings and the player owns its controls', async ({ page }) => {
  await mobileFixture(page, 'android')
  // 内置源由清单播种，清单在这里换成可控的 fixture 源，频道墙才有确定的台可点。
  await page.goto(origin + '/#/live')
  await expect(page.locator('.live-card')).toHaveCount(2)
  // 配置不该再压在频道墙上面。
  await expect(page.locator('.live-source')).toHaveCount(0)

  // 播放器自己画控件，video 上没有浏览器原生那套。
  await page.locator('.live-card', { hasText: '回归一台' }).tap()
  await expect(page.locator('.live-player')).toBeVisible()
  await expect(page.locator('.live-stage__video')).not.toHaveAttribute('controls', /.*/)

  // 换台面板就在播放器里，手机竖屏默认展开，点第二个台直接切。
  await expect(page.locator('.live-strip')).toHaveAttribute('data-open', '')
  await page.locator('.live-strip__item', { hasText: '回归二台' }).tap()
  await expect(page.locator('.live-top__name')).toHaveText('回归二台')

  // 控件正常播放几秒后会隐去，点画面才回来——所以先点一下再按返回。
  await revealPlayerChrome(page)
  await page.locator('.live-top .icon-btn').first().tap()
  await expect(page.locator('.live-grid')).toBeVisible()

  // 源管理在设置里：同一页两个「管理」按钮各干各的。
  await page.goto(origin + '/#/settings')
  await expect(page.getByRole('button', { name: extra.routeManage, exact: true })).toHaveCount(1)
  await page.getByRole('button', { name: extra.liveSourcesManageLabel, exact: true }).tap()
  const dialog = page.getByRole('dialog', { name: extra.liveSourcesTitle })
  await expect(dialog).toBeVisible()
  const seeded = dialog.locator('.live-source', { hasText: '回归直播源' })
  await expect(seeded).toHaveAttribute('data-active', '')

  // 移除要按两次，第一次只换成确认。
  await seeded.getByRole('button', { name: extra.liveRemove }).tap()
  await expect(seeded.getByRole('button', { name: extra.liveRemoveConfirm })).toBeVisible()
  await seeded.getByRole('button', { name: extra.liveRemoveConfirm }).tap()
  await expect(dialog.locator('.live-source')).toHaveCount(0)
})

/** 播放器控件会自动隐去，隐去时子元素不接受指针事件，先点一下画面把它们叫回来。 */
async function revealPlayerChrome(page: Page) {
  const chrome = page.locator('.live-chrome')
  if ((await chrome.getAttribute('data-hidden')) !== null) {
    // 落在画面中间：顶栏和底部控制条都不在那儿，点不中任何按钮。
    await page.locator('.live-stage').tap({ position: { x: 30, y: 30 } })
  }
  await expect(chrome).not.toHaveAttribute('data-hidden', '')
}

test('mobile direct source search stays off by default, then reports each route latency', async ({ page, browserName }) => {
  const host = await videoHost()
  const origin = host.origin
  page.once('close', host.close)
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android', origin)
  await page.goto(origin + '/#/settings')
  await expectSettingsReady(page)

  // 默认关闭：开关是关的，接口压根不该被界面调用。
  const before = await page.evaluate(() => window.lumi.user.get().then(state => state.settings.directSourceSearch))
  expect(before).toBe(false)
  await expect(page.getByRole('switch', { name: extra.sourceSearchSetting })).toHaveAttribute('aria-checked', 'false')

  // 打开开关以后，关键词直接问每条线路，每家线路各带自己的响应时间。
  await page.getByRole('switch', { name: extra.sourceSearchSetting }).tap()
  await expect(page.getByRole('switch', { name: extra.sourceSearchSetting })).toHaveAttribute('aria-checked', 'true')
  await expect.poll(() => page.evaluate(() => window.lumi.user.get().then(state => state.settings.directSourceSearch))).toBe(true)
  // 开关的圆点是滑动着过去的，等它落位再截图，否则拍到的是半路的样子。
  await page.waitForTimeout(500)
  await page.screenshot({ path: join('.tmp', 'e2e-mobile-settings-direct.png'), fullPage: true })
  const result = await page.evaluate(() => window.lumi.data.sourceSearch!('回归影片'))
  expect(result.groups.length).toBe(3)
  expect(result.groups.every(group => group.ms >= 0)).toBe(true)
  expect(result.groups.flatMap(group => group.items).every(item => item.id.startsWith('sf-'))).toBe(true)

  // 直接搜到的条目记着自己的线路和 vod_id：详情能打开，也能真的播出来。
  // 挑 mp4 那条线路：HLS 那条在这个夹具里没有真的切片可放，验证的是"能打开、能起播"。
  const first = result.groups.find(group => group.sourceKey === 'a')!.items[0]!
  expect(first.id).toBe('sf-a_1')
  await page.evaluate(query => { location.hash = '#/search?q=' + encodeURIComponent(query) }, '回归影片')
  await expect(page.locator('.source-search')).toBeVisible({ timeout: 20_000 })
  await page.screenshot({ path: join('.tmp', 'e2e-mobile-direct-search.png'), fullPage: true })
  // 手机上详情页本身就是播放页，进去就会起播。
  await page.evaluate(id => { location.hash = '#/detail/' + id }, first.id)
  const video = page.locator('.player__video')
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState), { timeout: 20_000 }).toBeGreaterThanOrEqual(2)
})

test('the phone player keeps the network readout in its corner', async ({ page, browserName }) => {
  const { files } = await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  // 取样走本机代理；给它一小片真字节，读数才有真数字。
  const probed: string[] = []
  await page.route(origin + '/__lumi/fetch', route => {
    const payload = route.request().postDataJSON() as { url: string; headers?: Record<string, string> }
    const range = payload.headers?.Range
    if (!range) return route.fallback()
    probed.push(payload.url)
    const size = Number(/-(\d+)$/.exec(range)?.[1] ?? 0) + 1
    return route.fulfill({
      status: 206,
      headers: { 'x-upstream-status': '206', 'content-type': 'video/mp2t' },
      body: Buffer.alloc(size, 7),
    })
  })
  files.set('user-state', JSON.stringify({ favorites: [], history: [], searches: [], settings: { netmeter: true } }))
  await page.goto(`${origin}/#/play/${work}/1`)
  const meter = page.locator('.player__netmeter')
  await expect(meter).toBeVisible({ timeout: 20000 })
  await expect(meter).toContainText(/\d+ (B|KB|MB)\/s/, { timeout: 20000 })
  await expect(meter).toContainText(/\d+ ms/, { timeout: 20000 })

  // 读数要贴在右下角，并且不压住控件那一行。
  const box = await meter.boundingBox()
  const frame = await page.locator('.player').boundingBox()
  const bar = page.locator('.player__bar')
  const barBox = (await bar.count()) ? await bar.boundingBox() : null
  expect(box && frame).toBeTruthy()
  expect(box!.x + box!.width).toBeGreaterThan(frame!.x + frame!.width * 0.6)
  expect(box!.y + box!.height).toBeGreaterThan(frame!.y + frame!.height * 0.55)
  if (barBox) expect(box!.y + box!.height).toBeLessThanOrEqual(barBox.y + 1)

  // 读数要量的是线路，不是本机代理这一次往返。
  expect(probed.length).toBeGreaterThan(0)
  expect(probed.filter(url => url.includes('127.0.0.1'))).toEqual([])
})

test('the phone short channel lists cards instead of refusing the channel', async ({ page, browserName }) => {
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android')
  await page.goto(origin + '/#/channel/short')

  // 以前这一页直接报 Invalid channel：手机端的频道白名单里没有短剧。
  const links = page.locator('a[href^="#/detail/sd-"]')
  await expect(links.first()).toBeVisible({ timeout: 20_000 })
  await expect(page.locator('body')).not.toContainText('Invalid channel')
  // 三家片源：'a' 的「短剧」档是空的，得靠古装仙侠那一档出片，所以三家都要有内容。
  await expect.poll(() => links.count(), { timeout: 20_000 }).toBeGreaterThan(9)
  await expect(page.locator('body')).toContainText('a号短剧1')
  await page.screenshot({ path: join('.tmp', 'e2e-mobile-short-channel.png'), fullPage: true })

  // 分类筛选项来自片源自家的分类，不是豆瓣那套。
  const genres = await page.evaluate(() => window.lumi.data.filters('short').then(filters => filters.genres))
  expect(genres).toContain('短剧')
  expect(genres).toContain('古装')

  // 条目记着自己的片源和 vod_id：详情能打开。
  const first = await page.evaluate(() => window.lumi.data.channel('short', { sort: 'hot' }).then(page => page.items[0]!))
  expect(first.id.startsWith('sd-')).toBe(true)
  const detail = await page.evaluate(id => window.lumi.data.detail(id), first.id)
  expect(detail.title).toBe(first.title)
  expect(detail.episodes).toBe(2)

  // 收藏、历史里存的是同一个 id：豆瓣不认识它，得由短剧频道自己认领回来。
  const library = await page.evaluate(id => window.lumi.data.libraryPage([id]), first.id)
  expect(library.items.map(item => item.id)).toContain(first.id)
  expect(library.failures).toHaveLength(0)
})

test('phone settings enables the Hongguo full-episode experiment and the detail page plays an episode', async ({ page, browserName }) => {
  test.setTimeout(90_000)
  const host = await videoHost()
  page.once('close', host.close)
  // Chromium 的 loopback 地址空间保护会拒绝 29693 → 其他端口的视频请求；页面和视频同源，和真实手机里的原生壳一致。
  await mobileFixture(page, browserName === 'webkit' ? 'ios' : 'android', host.origin)
  await page.route(host.origin + '/episode.mp4', route => route.continue())
  await page.route(host.origin + '/portrait.mp4', route => route.continue())
  // WebKit 的原生播放控件会把内置图标当 blob: 图片来取；catch-all 会把它当本地文件读（ENOENT）。
  await page.route(/^blob:/, route => route.fulfill({ status: 404, body: '' }))
  const native: Array<{ enabled: boolean; orientation?: string }> = []
  await page.route(host.origin + '/__lumi/native/fullscreen', route => {
    native.push(route.request().postDataJSON())
    return route.fulfill({ status: 204 })
  })
  await page.goto(host.origin + '/#/settings')
  const toggle = page.getByRole('switch', { name: extra.hongguoExperimentalSetting })
  await expect(toggle).toBeVisible()
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect(toggle).toBeChecked()

  await page.evaluate((videoOrigin: string) => {
    const api = window.lumi.hongguo!
    api.detail = async () => ({ id: '123456', title: '红果实验剧', cover: '', intro: '竖屏短剧', tags: [], episodes: 3, freeEpisodes: 0, rating: 0, previews: [] })
    api.episodes = async () => [
      { number: 1, id: 'ep-1', playable: true },
      { number: 2, id: 'ep-2', playable: true },
      { number: 3, id: 'ep-3', playable: true },
    ]
    api.play = async (_id: string, episode: number) => {
      ;(window as unknown as { __playedNumbers: number[] }).__playedNumbers.push(episode)
      return { url: videoOrigin + '/episode.mp4', duration: 30, definition: '720p' }
    }
    ;(window as unknown as { __playedNumbers: number[] }).__playedNumbers = []
  }, host.origin)

  // 红果列表页和频道页是同一套手机布局：顶栏带红果 tab，分类是横向 chips，没有桌面页头。
  await page.evaluate(() => { location.hash = '#/hongguo' })
  await expect(page.locator('.topbar__tabs').getByRole('link', { name: extra.navHongguo })).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('.hongguo__kinds .chip')).toHaveCount(3)
  await expect(page.locator('.hongguo__kinds .chip').first()).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.page__title')).toHaveCount(0)

  await page.evaluate(() => { location.hash = '#/hongguo/123456' })
  await expect(page.locator('.mobile-watch .watch-head__title')).toHaveText('红果实验剧')
  await expect(page.getByRole('heading', { name: '选集' })).toBeVisible()
  await page.getByRole('button', { name: /播放第 1 集/ }).click()
  await expect(page.locator('.hongguo__video')).toHaveAttribute('src', /episode\.mp4$/)
  expect(await page.evaluate(() => (window as unknown as { __playedNumbers: number[] }).__playedNumbers)).toEqual([1])
  // 控件条沿用普通播放页：不再有浏览器原生控件，放大按钮在播放器底部控制行的最右边。
  await expect(page.locator('.hongguo__video')).not.toHaveAttribute('controls', '')
  await expect(page.getByRole('button', { name: /^全屏/ })).toHaveCount(1)
  await expect(page.locator('.player__bottom .player__bar .icon-btn[aria-label="全屏"]')).toBeVisible()
  const chromeBox = await page.evaluate(() => {
    const stage = document.querySelector('.hongguo-watch__player')!.getBoundingClientRect()
    const button = document.querySelector('.player__bottom .player__bar .icon-btn[aria-label="全屏"]')!.getBoundingClientRect()
    return { right: Math.round(stage.right - button.right), bottom: Math.round(stage.bottom - button.bottom) }
  })
  expect(chromeBox.right).toBeLessThanOrEqual(10)
  expect(chromeBox.bottom).toBeLessThanOrEqual(44)

  // 播放 / 暂停 / 拖进度都用这套控件。
  await expect.poll(() => page.evaluate(() => (document.querySelector('.hongguo__video') as HTMLVideoElement).paused)).toBe(false)
  await page.locator('.player__bottom .player__play').click()
  await expect.poll(() => page.evaluate(() => (document.querySelector('.hongguo__video') as HTMLVideoElement).paused)).toBe(true)
  await expect(page.locator('.player__bottom .player__play')).toHaveAttribute('aria-label', '播放')
  await page.locator('.player__bottom .player__play').click()
  await expect.poll(() => page.evaluate(() => (document.querySelector('.hongguo__video') as HTMLVideoElement).paused)).toBe(false)
  await page.locator('.player__bottom .seek').click({ position: { x: 195, y: 12 } })
  await expect.poll(() => page.evaluate(() => (document.querySelector('.hongguo__video') as HTMLVideoElement).currentTime)).toBeGreaterThan(10)

  // 播放中也能选集：浮层上的「选集」打开和主播放器同一套的选集面板。
  await page.getByRole('button', { name: '选集' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.getByRole('dialog').getByRole('button', { name: '2', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => (window as unknown as { __playedNumbers: number[] }).__playedNumbers)).toEqual([1, 2])

  // 横向视频：全屏仍是横屏（给原生端带 orientation 提示），视频铺满视口。
  await page.getByRole('button', { name: /^全屏/ }).click()
  await expect(page.locator('.mobile-watch')).toHaveAttribute('data-fullscreen', '')
  await expect.poll(() => native).toEqual([{ enabled: true, orientation: 'landscape' }])
  const box = await page.evaluate(() => {
    const rect = document.querySelector('.hongguo__video')!.getBoundingClientRect()
    return { w: Math.round(rect.width), h: Math.round(rect.height), iw: innerWidth, ih: innerHeight }
  })
  expect(Math.abs(box.w - box.iw)).toBeLessThanOrEqual(2)
  expect(Math.abs(box.h - box.ih)).toBeLessThanOrEqual(2)

  // 全屏里同样能选集；选完面板关掉，播放继续。
  await page.getByRole('button', { name: '选集' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.getByRole('dialog').getByRole('button', { name: '3', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => (window as unknown as { __playedNumbers: number[] }).__playedNumbers)).toEqual([1, 2, 3])

  await page.getByRole('button', { name: '退出全屏' }).click()
  await expect(page.locator('.mobile-watch')).not.toHaveAttribute('data-fullscreen', '')
  await expect.poll(() => native).toEqual([{ enabled: true, orientation: 'landscape' }, { enabled: false }])

  // 竖屏视频：舞台仍是普通播放页的 16:9（画面在黑边里居中），全屏带 portrait 提示。
  await page.evaluate((videoOrigin: string) => {
    window.lumi.hongguo!.play = async (_id: string, episode: number) => {
      ;(window as unknown as { __playedNumbers: number[] }).__playedNumbers.push(episode)
      return { url: videoOrigin + '/portrait.mp4', duration: 30, definition: '720p' }
    }
  }, host.origin)
  await page.locator('.mobile-watch__body .eps .ep').first().click()
  await page.waitForFunction(() => document.querySelector('video')?.videoWidth === 90)
  await expect.poll(() => page.evaluate(() => {
    const rect = document.querySelector('.hongguo-watch__player')!.getBoundingClientRect()
    return Math.abs(rect.width / rect.height - 16 / 9) < 0.05 && Math.abs(rect.width - innerWidth) <= 2
  })).toBe(true)
  await page.getByRole('button', { name: /^全屏/ }).click()
  await expect.poll(() => native).toEqual([{ enabled: true, orientation: 'landscape' }, { enabled: false }, { enabled: true, orientation: 'portrait' }])
  await page.getByRole('button', { name: '退出全屏' }).click()
  await expect(page.locator('.mobile-watch')).not.toHaveAttribute('data-fullscreen', '')

  // 竖屏片源：在画面上滑一下换到下一集，下滑回到上一集。
  if (browserName === 'chromium') {
    const stage = (await page.locator('.hongguo-watch__player').boundingBox())!
    const x = Math.round(stage.x + stage.width * 0.25)
    const from = { x, y: Math.round(stage.y + stage.height * 0.45) }
    await touchSwipe(page, from, { x, y: Math.round(stage.y + stage.height * 0.05) })
    await expect.poll(() => page.evaluate(() => (window as unknown as { __playedNumbers: number[] }).__playedNumbers)).toEqual([1, 2, 3, 1, 2])
    await touchSwipe(page, from, { x, y: Math.round(stage.y + stage.height * 0.85) })
    await expect.poll(() => page.evaluate(() => (window as unknown as { __playedNumbers: number[] }).__playedNumbers)).toEqual([1, 2, 3, 1, 2, 1])
  }
})
