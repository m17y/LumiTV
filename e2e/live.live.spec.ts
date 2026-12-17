import { test, expect, _electron, type ElectronApplication, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

let app: ElectronApplication, page: Page, dir: string

test.beforeEach(async ({}, info) => {
  dir = resolve('.tmp/live-live', info.title.replace(/[^a-z0-9]/gi, '-').slice(0, 50) + '-' + Date.now())
  mkdirSync(dir, { recursive: true })
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'LUMI_E2E_NETWORK_ORIGIN', 'LUMI_SOURCE_CONFIG', 'ELECTRON_RENDERER_URL']) delete env[key]
  env.LUMI_USER_DATA_DIR = join(dir, 'user-data')
  app = await _electron.launch({ args: [process.cwd()], env, cwd: process.cwd(), timeout: 30000 })
  page = await app.firstWindow()
  await page.locator('.topbar').waitFor()
})

test.afterEach(async () => { await app?.close() })

test('the recommended live source is the one already selected', async () => {
  const info = await page.evaluate(async () => {
    const api = (window as any).lumi.live
    await api.refresh()
    const sources = await api.sources()
    const catalogue = await api.catalogue()
    let stream = ''
    try {
      stream = (await api.stream(catalogue.channels[0].id, 0)).url
    } catch (error) {
      stream = 'ERR ' + String(error)
    }
    return {
      urls: sources.map((source: any) => source.url),
      sources: sources.map((source: any) => source.name + (source.active ? '*' : '')),
      groups: catalogue.groups.map((group: any) => group.name + ':' + group.count),
      channels: catalogue.channels.length,
      sample: catalogue.channels.slice(0, 3).map((channel: any) => channel.name),
      stream,
    }
  })
  console.log('LIVE ' + JSON.stringify(info))
  expect(info.sources[0]).toContain('精选')
  // 装的是包里那份清单（不走网络），老清单里那些 http 死链不会再出现在这一档。
  expect(info.urls[0]).toBe('lumi://bundled/live/curated.m3u')
  expect(info.channels).toBeGreaterThan(150)
  // 线路得能交给播放器：桌面端一律经本机服务中转。
  expect(info.stream).toMatch(/^http:\/\/127\.0\.0\.1:/)

  await page.evaluate(() => { location.hash = '#/live' })
  await page.locator('.live-card').first().waitFor({ timeout: 60000 })
  const cards = await page.locator('.live-card').count()
  console.log('CARDS ' + cards)
  await page.screenshot({ path: join(dir, 'live.png') })
  expect(cards).toBeGreaterThan(5)

  // 央视频道是这次补的重点：以前这一档只有两个台。
  const cctv = (info.groups as string[]).find(group => group.startsWith('央视:'))
  expect(Number(cctv?.split(':')[1] ?? 0)).toBeGreaterThanOrEqual(15)
  await page.getByRole('button', { name: /^央视/ }).first().click()
  await page.waitForTimeout(600)
  await page.screenshot({ path: join(dir, 'live-cctv.png') })
})
