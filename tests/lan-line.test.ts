import { describe, expect, test, vi } from 'vitest'
import { isLocalHostName, permitLanOrigin, routeUrl } from '../src/shared/custom-route-address'
import { CustomRoutes, type RouteRead } from '../src/shared/custom-routes'

const PRIVATE = 'http://127.0.0.1:7024/api/tvbox/subscription?token=t'
const CONTENT = JSON.stringify({
  spider: 'http://127.0.0.1:7024/Omnibox.jar;md5;cc3b3d2ddf389338b62eccd4a938b610',
  sites: [{ key: 'js_local', name: '本地线路', type: 3, searchable: 1, api: 'http://127.0.0.1:7024/js/local.js' }],
  lives: [{ name: 'IPTV-org 中国', type: 0, url: 'http://127.0.0.1:7024/api/tvbox/live-rooms.m3u?token=t' }],
})

function memory(): { storage: { read: () => string | null; write: (next: string) => void }; saved: () => string; read: RouteRead } {
  let text: string | null = null
  return {
    storage: { read: () => text, write: (next: string) => { text = next } },
    saved: () => text ?? '',
    read: (async (url: URL) => ({ text: CONTENT, url })) as RouteRead,
  }
}

describe('局域网线路', () => {
  test('未登记时私有地址仍被拒绝', () => {
    expect(() => routeUrl('http://127.0.0.1:7024/x')).toThrow()
    expect(() => routeUrl('http://192.168.1.9/x')).toThrow()
    expect(() => routeUrl('http://lumitv.local:7024/x')).toThrow()
  })

  test('登记后只放行该来源，兄弟端口与其它局域网地址仍拒绝', () => {
    permitLanOrigin('http://127.0.0.1:7024')
    expect(routeUrl('http://127.0.0.1:7024/x').href).toBe('http://127.0.0.1:7024/x')
    expect(() => routeUrl('http://127.0.0.1:7025/x')).toThrow()
    expect(() => routeUrl('http://192.168.1.9/x')).toThrow()
    expect(() => routeUrl('http://10.0.0.5/x')).toThrow()
  })

  test('协议与凭据规则对局域网线路同样生效', () => {
    expect(() => routeUrl('ftp://127.0.0.1:7024/x')).toThrow()
    expect(() => routeUrl('http://user:pass@127.0.0.1:7024/x')).toThrow()
  })

  test('isLocalHostName 覆盖常见私有形态', () => {
    for (const host of ['127.0.0.1', '192.168.1.9', '10.0.0.5', '172.20.1.1', 'lumitv.local', 'localhost', 'box.lan', '::1', 'fc00::1']) {
      expect(isLocalHostName(host), host).toBe(true)
    }
    for (const host of ['example.com', '8.8.8.8', 'tv.momoyu.site']) {
      expect(isLocalHostName(host), host).toBe(false)
    }
  })

  test('用户添加的局域网线路可以导入并保留其站点', async () => {
    const { storage, saved, read } = memory()
    const routes = new CustomRoutes(storage, read)
    const snapshot = await routes.add('LumiTV 本地', PRIVATE)
    expect(snapshot.routes).toHaveLength(1)
    const stored = JSON.parse(saved())
    expect(stored.routes[0].url).toBe(PRIVATE)
    expect(stored.routes[0].sources[0].api).toBe('http://127.0.0.1:7024/js/local.js')
  })

  test('重启后已保存的局域网线路仍能读回', async () => {
    const { storage, read } = memory()
    await new CustomRoutes(storage, read).add('LumiTV 本地', PRIVATE)
    // 全新模块实例 = 空的登记表，等价于进程重启
    vi.resetModules()
    const fresh = await import('../src/shared/custom-routes')
    const snapshot = await new fresh.CustomRoutes(storage, read).get()
    expect(snapshot.routes).toHaveLength(1)
  })

  test('远端线路若指向私有地址仍被拒绝', async () => {
    const { storage } = memory()
    const hostile: RouteRead = async () => ({
      text: JSON.stringify({ sites: [{ key: 'x', name: 'x', type: 4, searchable: 1, api: 'http://192.168.1.9/api.php/provide/vod' }] }),
      url: new URL('https://lines.example/api'),
    })
    const routes = new CustomRoutes(storage, hostile)
    await expect(routes.add('远程', 'https://lines.example/api')).rejects.toThrow()
  })
})
