import { expect, test } from 'vitest'
import { extra } from '../src/copy.extra'
import { customLines, readCustomCatalogue, resolveCustomEpisode } from '../src/shared/custom-catalogue'
import { CustomRoutes, RouteHttpError, enabledSources, parseRoute, type RouteRead } from '../src/shared/custom-routes'

const base = 'https://catalogue.example.org/repository/'
const config = JSON.stringify({ sites: [
  { type: 0, key: 'xml', api: base + 'vod' },
  { type: 3, key: 'spider', api: 'csp_Example' },
  { type: 1, key: 'disabled', api: base + 'second', searchable: '0' },
] })

test('imports the TVBox hex envelope through the shared route importer', async () => {
  const encoder = new TextEncoder()
  const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  const keyText = 'box-example-key!'
  const ivText = 'example-tv-iv'
  const key = await crypto.subtle.importKey('raw', encoder.encode(keyText), 'AES-CBC', false, ['encrypt'])
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: encoder.encode(ivText.padEnd(16, '0')) }, key, encoder.encode(config)))
  const envelope = '2423' + hex(encoder.encode(keyText)) + '2324' + hex(cipher) + hex(encoder.encode(ivText))
  const routes = new CustomRoutes({ read: () => null, write: () => {} }, async () => { throw new Error('Offline catalogue') })
  const { routes: [route] } = await routes.add('加密配置', envelope)
  await routes.setEnabled(route!.id, true)
  expect((await routes.pool()).sources.map(source => source.api)).toEqual([base + 'vod'])
  expect(parseRoute(btoa(config), 'plain-base64').sources.map(source => source.api)).toEqual([base + 'vod'])
})

test('deduplicates equivalent sites across enabled routes without merging different request headers', async () => {
  const routes = new CustomRoutes({ read: () => null, write: () => {} }, async () => { throw new Error('Offline catalogue') })
  const input = (api: string, name: string, referer: string) => JSON.stringify({ sites: [{ type: 1, api, name, headers: { Referer: referer } }] })
  const api = 'https://catalogue.example.org/api.php/provide/vod/'
  const first = (await routes.add('第一条', input(api + '?ac=detail', '原站点', 'https://a.example.org/'))).routes[0]!
  const second = (await routes.add('第二条', input(api, '同一站点', 'https://a.example.org/'))).routes[1]!
  const third = (await routes.add('第三条', input(api, '用户配置不同', 'https://b.example.org/'))).routes[2]!
  await routes.setEnabled(first.id, true)
  await routes.setEnabled(second.id, true)
  await routes.setEnabled(third.id, true)
  expect((await routes.pool()).sources.map(source => source.name)).toEqual(['原站点', '用户配置不同'])
  await routes.setEnabled(first.id, false)
  expect((await routes.pool()).sources.map(source => source.name)).toEqual(['同一站点', '用户配置不同'])
})

test('uses a configured TVBox JSON parser for a Type 4 play result that asks for parsing', async () => {
  const source = parseRoute(JSON.stringify({
    sites: [{ type: 4, api: base + 'remote' }],
    parses: [{ type: 1, url: 'https://parser.example.org/vod?url=', ext: { header: { 'User-Agent': 'Fixture/1' } } }],
  }), 'route').sources[0]!
  const episode = customLines(source, { vod_play_from: 'remote', vod_play_url: '正片$token' })[0]!.episodes[0]!
  const resolved = await resolveCustomEpisode(source, episode, async (url, options) => {
    if (url.href.startsWith(base + 'remote')) return { url, text: JSON.stringify({ parse: 1, url: 'https://video.example.org/watch/1' }) }
    expect(url.searchParams.get('url')).toBe('https://video.example.org/watch/1')
    expect(options?.headers).toEqual({ 'user-agent': 'Fixture/1' })
    return { url, text: JSON.stringify({ url: 'https://cdn.example.org/segment-directory', type: 'm3u8' }) }
  })
  expect(resolved).toMatchObject({ url: 'https://cdn.example.org/segment-directory', format: 'hls' })
})

test('imports comment-tolerant sites and a child from the final address of a redirected route', async () => {
  const parsed = parseRoute(`/* route */ { "sites": [ { "type": "1", "api": "https://catalogue.example.org/vod", }, ], }`, 'route')
  expect(parsed.sources).toMatchObject([{ custom: { type: 1 }, api: 'https://catalogue.example.org/vod' }])
  expect(parseRoute(config, 'route').sources).toHaveLength(1)
  const routes = new CustomRoutes({ read: () => null, write: () => {} }, async url => {
    if (url.pathname === '/root') return { url: new URL(base), text: '{"sites":[],"storeHouse":[{"sourceName":"备用","sourceUrl":"child"}]}' }
    if (url.href === base + 'child') return { url, text: '{"sites":[{"type":1,"api":"./cms"}]}' }
    throw new Error('Unexpected request')
  })
  const added = (await routes.add('', 'https://catalogue.example.org/root')).routes[0]!
  expect(added.children).toEqual([{ name: '备用', url: base + 'child' }])
  const original = await routes.pool()
  const selected = await routes.selectChild(added.id, base + 'child')
  expect(selected.routes[0]).toMatchObject({ childUrl: base + 'child', enabled: false })
  expect(await routes.pool()).toEqual(original)
  await routes.setEnabled(added.id, true)
  expect((await routes.pool()).sources[0]?.api).toBe(base + 'cms')
})

test('persists independent switches and invalidates playback only after a committed change', async () => {
  let stored: string | null = null
  let failed = false
  const storage = {
    read: () => stored,
    write: (next: string) => {
      if (failed) throw new Error('write failed')
      stored = next
    },
  }
  const routes = new CustomRoutes(storage, async () => { throw new Error('Unexpected network request') })
  const [first, second] = await Promise.all([
    routes.add('本地配置', config),
    routes.add('另一个配置', config.replace('/vod', '/other')),
  ])
  const id = first.routes[0]!.id
  const secondId = second.routes[1]!.id
  expect(second.routes).toHaveLength(2)
  const builtIn = { key: 'built-in', api: base + 'builtin', name: '内置', enabled: true, priority: 100, adPaths: [], fingerprints: [] }
  await Promise.all([routes.setEnabled(id, true), routes.setEnabled(secondId, true)])
  const mixed = await routes.pool()
  expect(enabledSources([builtIn, { ...builtIn, key: 'hidden', enabled: false }], mixed).map(source => source.api))
    .toEqual([base + 'builtin', base + 'vod', base + 'other'])
  await routes.setEnabled(null, false)
  expect(mixed.signal.aborted).toBe(true)
  const active = await routes.pool()
  expect(enabledSources([builtIn], active).map(source => source.api)).toEqual([base + 'vod', base + 'other'])
  const restored = new CustomRoutes(storage, async () => { throw new Error('Unexpected network request') })
  expect(await restored.get()).toEqual(await routes.get())
  expect((await restored.pool()).sources).toEqual(active.sources)
  failed = true
  await expect(routes.remove(id)).rejects.toThrow(extra.saveError)
  expect((await routes.pool()).signal).toBe(active.signal)
  expect(active.signal.aborted).toBe(false)
  failed = false
  await routes.remove(id)
  expect(active.signal.aborted).toBe(true)
  expect((await routes.pool()).sources.map(source => source.api)).toEqual([base + 'other'])
  await routes.setEnabled(secondId, false)
  expect(enabledSources([builtIn], await routes.pool())).toEqual([])
  await routes.setEnabled(null, true)
  expect(enabledSources([builtIn], await routes.pool())).toEqual([builtIn])
})

test.each([true, false])('migrates the previous exclusive route setting (custom selected: %s)', async custom => {
  let saved: string | null = null
  const storage = { read: () => saved, write: (value: string) => { saved = value } }
  const readUrl = async () => { throw new Error('Unexpected network request') }
  const original = new CustomRoutes(storage, readUrl)
  const { routes: [route] } = await original.add('旧线路', config)
  const { routes } = JSON.parse(saved!)
  delete routes[0].configText
  saved = JSON.stringify({ version: 1, activeId: custom ? route!.id : null, routes })
  const migrated = new CustomRoutes(storage, readUrl)
  expect(await migrated.get()).toMatchObject({ builtInEnabled: !custom, routes: [{ id: route!.id, enabled: custom }] })
  expect((await migrated.pool()).sources).toHaveLength(custom ? 1 : 0)
  const reconstructed = await migrated.config(route!.id)
  expect(parseRoute(reconstructed, route!.id).sources).toEqual(parseRoute(config, route!.id).sources)
  expect((await migrated.edit(route!.id, '重命名', reconstructed)).routes[0]).toMatchObject({ id: route!.id, name: '重命名', enabled: custom })
  await migrated.setEnabled(null, custom)
  expect(JSON.parse(saved!)).toMatchObject({ version: 3, builtInEnabled: custom, routes: [{ id: route!.id, enabled: custom }] })
})

test('config edits preserve route identity and invalidate playback only after saving', async () => {
  let saved: string | null = null
  let failWrite = false
  const storage = {
    read: () => saved,
    write: (value: string) => {
      if (failWrite) throw new Error('write failed')
      saved = value
    },
  }
  const noNetwork = async () => { throw new Error('Unexpected network request') }
  const routes = new CustomRoutes(storage, noNetwork)
  const input = '/* 保留原始配置 */\n' + config
  const edited = input.replace('/vod', '/edited')
  const { routes: [first] } = await routes.add('原线路', input)
  const id = first!.id
  await routes.setEnabled(id, true)
  const before = await routes.pool()
  expect(await routes.config(id)).toBe(input)
  await routes.edit(id, '已重命名', input)
  expect((await routes.pool()).signal).toBe(before.signal)
  await expect(routes.edit(id, '无效配置', 'not json')).rejects.toThrow(extra.customRouteFormat)
  failWrite = true
  await expect(routes.edit(id, '无效写入', edited)).rejects.toThrow(extra.saveError)
  expect(await routes.config(id)).toBe(input)
  expect(before.signal.aborted).toBe(false)
  failWrite = false
  expect((await routes.edit(id, '新线路', edited)).routes).toMatchObject([{ id, name: '新线路', enabled: true }])
  expect(before.signal.aborted).toBe(true)
  expect((await routes.pool()).sources.map(source => source.api)).toEqual([base + 'edited'])
  const reloaded = new CustomRoutes(storage, noNetwork)
  expect(await reloaded.config(id)).toBe(edited)
  const { routes: [current, added] } = await reloaded.add('再次导入旧配置', input)
  expect(added?.id).not.toBe(current?.id)
  await expect(reloaded.edit(id, '重复配置', input)).rejects.toThrow(extra.customRouteDuplicate)
  expect(await reloaded.config(id)).toBe(edited)
})

const cmsJson = { page: 1, pagecount: 1, total: 1, list: [{
  vod_id: 1, vod_name: '测试影片', vod_year: '2023', vod_play_from: 'm3u8', vod_play_url: '正片$https://media.example.org/movie.m3u8',
}] }
const cmsXml = `<rss version="5.1"><list page="1" pagecount="1"><video><id>1</id><name>测试影片</name><year>2023</year>
  <dl><dd flag="hls"><![CDATA[第1集$https://media.example.org/e1.m3u8?key=value$other#第2集$https://media.example.org/e2.m3u8$other]]></dd></dl>
  </video></list></rss>`

test('imports a single TVBox repository and direct XML together, retaining only supported catalogue endpoints', async () => {
  let saved: string | null = null
  const storage = { read: () => saved, write: (value: string) => { saved = value } }
  const read: RouteRead = async url => {
    const config = (body: unknown) => ({ url, text: JSON.stringify(body) })
    switch (url.pathname) {
      case '/route.json': return config({
        lives: [{ url: '/live.m3u' }], parses: [{ url: '/parser' }], spider: '/remote.jar',
        sites: [
          { name: '点播', type: 1, api: '/vod' }, { type: 3, api: '/plugin' }, { type: 1, searchable: 0, api: '/disabled' },
          { type: 1, api: '/channels' }, { type: 1, api: '/landing' }, { type: 1, api: '/missing' }, { type: 1, api: '/search-closed' },
          { type: 0, api: '/api.php/provide/art/at/xml' },
        ],
      })
      case '/vod': return config(cmsJson)
      case '/channels': return config({ list: [{ id: 1, name: '频道' }] })
      case '/landing': return { url, text: '<html><body>推广页</body></html>' }
      case '/missing': throw new RouteHttpError(404)
      case '/search-closed': return url.searchParams.has('wd') ? { url, text: '暂不支持搜索' } : config(cmsJson)
      case '/api.php/Seacms/vod/': return { url, text: cmsXml }
      default: throw new Error(`Unexpected request ${url.pathname}`)
    }
  }
  const requests: string[] = []
  const transport: RouteRead = async (url, options) => { requests.push(url.pathname); return read(url, options) }
  const routeA = new CustomRoutes(storage, transport)
  const input = 'https://repo.example.org/route.json\r\n\r\n  xml.example.org/api.php/Seacms/vod/?ac=list'
  const { routes: [route] } = await routeA.add('线路 A', input)
  await routeA.setEnabled(route!.id, true)
  const restored = new CustomRoutes(storage, transport)
  expect(await restored.config(route!.id)).toBe(input)
  const { sources } = await restored.pool()
  expect(sources.map(({ api, custom }) => [api, custom.type])).toEqual([
    ['https://repo.example.org/vod', 1], ['https://xml.example.org/api.php/Seacms/vod/', 0],
  ])
  expect(requests.filter(path => ['/live.m3u', '/parser', '/remote.jar', '/plugin', '/disabled', '/api.php/provide/art/at/xml'].includes(path))).toEqual([])
  const { list: [record] } = await readCustomCatalogue(sources[1]!, transport, { wd: '测试影片', pg: '1' })
  expect(customLines(sources[1]!, record!)[0]?.episodes.map(episode => episode.url))
    .toEqual(['https://media.example.org/e1.m3u8?key=value', 'https://media.example.org/e2.m3u8'])
  await expect(restored.edit(route!.id, '线路 A', 'https://repo.example.org/route.json\nhttps://next.example.org/a https://trailing.example.org'))
    .rejects.toThrow(extra.customRouteAddress)
  await expect(restored.edit(route!.id, '线路 A', 'https://repo.example.org/search-closed')).rejects.toThrow(extra.customRouteUnsupported)
  expect(await restored.config(route!.id)).toBe(input)
})

test.each([
  ['catalogue.example.org', '/api.php/provide/vod/', ''],
  ['https://catalogue.example.org/api.php', '/api.php/provide/vod/', ''],
  ['https://catalogue.example.org/api.php/provide?from=hls&ac=list', '/api.php/provide/vod/', '?from=hls'],
  ['https://catalogue.example.org/api.php/provide/vod/at', '/api.php/provide/vod/at/xml/', ''],
  ['https://catalogue.example.org/api.php/vod/at/xml', '/api.php/provide/vod/at/xml/', ''],
  ['https://catalogue.example.org/library/provide', '/library/api.php/provide/vod/', ''],
  ['https://catalogue.example.org/inc', '/inc/api.php', ''],
])('resolves incomplete CMS address %s', async (input, path, query) => {
  const requests: URL[] = []
  const routes = new CustomRoutes({ read: () => null, write: () => {} }, async url => {
    requests.push(url)
    if (url.pathname === path) return { url, text: path.includes('/at/xml/') ? cmsXml : JSON.stringify(cmsJson) }
    return { url, text: '<html><body>官网</body></html>' }
  })
  const { routes: [route] } = await routes.add('', input)
  await routes.setEnabled(route!.id, true)
  expect((await routes.pool()).sources.map(source => source.api)).toEqual(['https://catalogue.example.org' + path + query])
  expect(requests[0]!.pathname).toBe(new URL(input.startsWith('https:') ? input : 'https://' + input).pathname)
})

test('uses the CMS address published on a site with a separate API domain', async () => {
  const home = 'https://portal.example.org/'
  const api = 'https://api.example.org/api.php/provide/vod/'
  const routes = new CustomRoutes({ read: () => null, write: () => {} }, async url => {
    if (url.href === home) return { url, text: `<!doctype html><div>JSON接口 ${api}?ac=list&amp;from=fixture</div>` }
    if (url.origin === 'https://api.example.org' && url.pathname === '/api.php/provide/vod/') return { url, text: JSON.stringify(cmsJson) }
    throw new Error('Unexpected network request')
  })
  const { routes: [route] } = await routes.add('', 'portal.example.org')
  await routes.setEnabled(route!.id, true)
  expect((await routes.pool()).sources.map(source => source.api)).toEqual([api + '?from=fixture'])
})

test.each(['header', 'headers'])('keeps safe playback %s overrides scoped to the resolved episode', async field => {
  const source = parseRoute(JSON.stringify({ sites: [{ type: 4, api: base + 'remote', headers: {
    Referer: 'https://catalogue.example.org/', 'User-Agent': 'Catalogue/1.0', Accept: 'application/json',
  } }] }), 'route').sources[0]!
  const original = structuredClone(source)
  const episode = customLines(source, { vod_play_from: 'remote', vod_play_url: '正片$token' })[0]!.episodes[0]!
  const overrides = { REFERER: 'https://player.example.org/', 'User-Agent': 'Player/2.0', Accept: 'video/*',
    Host: 'internal.local', Cookie: 'session=secret', Range: 'bytes=1-', 'X-Forwarded-For': '127.0.0.1' }
  const resolved = await resolveCustomEpisode(source, episode, async (url, options) => {
    expect(url.searchParams.get('play')).toBe('token')
    expect(options?.headers).toEqual(original.custom.headers)
    return { url, text: JSON.stringify({ url: [null, 'https://media.example.org/movie.m3u8'],
      [field]: field === 'header' ? overrides : JSON.stringify(overrides) }) }
  })
  expect(resolved).toMatchObject({ url: 'https://media.example.org/movie.m3u8', headers: {
    referer: 'https://player.example.org/', 'user-agent': 'Player/2.0', accept: 'video/*', cookie: 'session=secret', range: 'bytes=1-',
  } })
  expect(Object.keys(resolved.headers)).toEqual(['accept', 'cookie', 'range', 'referer', 'user-agent'])
  expect(source).toEqual(original)
})

test('invalid playback headers retain source defaults and direct media fallback still works', async () => {
  const source = parseRoute(JSON.stringify({ sites: [{ type: 4, api: base + 'remote', headers: {
    Referer: 'https://catalogue.example.org/', 'User-Agent': 'Catalogue/1.0',
  } }] }), 'route').sources[0]!
  const episode = customLines(source, { vod_play_from: 'remote', vod_play_url: '正片$https://media.example.org/movie.mp4' })[0]!.episodes[0]!
  for (const headers of ['invalid json', { Referer: 'ok\r\nHost: localhost', 'User-Agent': 'x'.repeat(1025) }]) {
    const resolved = await resolveCustomEpisode(source, episode, async url => ({ url,
      text: JSON.stringify({ url: episode.url, header: headers }) }))
    expect(resolved.headers).toEqual(source.custom.headers)
  }
  const fallback = await resolveCustomEpisode(source, episode, async () => { throw new Error('Offline') })
  expect(fallback).toMatchObject({ url: episode.url, format: 'mp4', headers: source.custom.headers })
})

test('a reachable endpoint that cannot be verified is not reported as undownloadable', async () => {
  const read: RouteRead = async (url) => {
    if (url.searchParams.has('wd')) throw new Error('Verification search timed out')
    return { text: JSON.stringify({ code: 1, list: [{
      vod_id: 1, vod_name: '示例影片', vod_play_from: 'm3u8',
      vod_play_url: '第1集$https://media.example.org/1.m3u8',
    }] }), url, status: 200, headers: {} }
  }
  const routes = new CustomRoutes({ read: () => null, write: () => {} }, read)
  await expect(routes.add('无法确认', 'https://unverified.example.org/api.php/provide/vod/'))
    .rejects.toThrow(extra.customRouteUnverified)
})
