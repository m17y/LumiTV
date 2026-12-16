import { test, expect, _electron, type ElectronApplication, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

let app: ElectronApplication, page: Page, dir: string

test.beforeEach(async ({}, info) => {
  dir = resolve('.tmp/short-live', info.title.replace(/[^a-z0-9]/gi, '-').slice(0, 50) + '-' + Date.now())
  mkdirSync(dir, { recursive: true })
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'LUMI_E2E_NETWORK_ORIGIN', 'LUMI_SOURCE_CONFIG', 'ELECTRON_RENDERER_URL']) delete env[key]
  env.LUMI_USER_DATA_DIR = join(dir, 'user-data')
  app = await _electron.launch({ args: [process.cwd()], env, cwd: process.cwd(), timeout: 30000 })
  page = await app.firstWindow()
  await page.locator('.topbar').waitFor()
})

test.afterEach(async () => { await app?.close() })

test('short drama channel shows real cards', async () => {
  const state = await page.evaluate(async () => {
    const api = (window as any).lumi.data
    const first = await api.channel('short', { sort: 'hot' }, undefined)
    const shorts = await api.channel('short', { sort: 'hot', genre: '短剧' }, undefined)
    const filters = await api.filters('short')
    return {
      genres: filters.genres,
      all: first.items.length,
      shorts: shorts.items.length,
      next: first.next,
      sources: Array.from(new Set(first.items.map((i: any) => String(i.id).split('-')[1]))),
      titles: first.items.slice(0, 4).map((i: any) => i.title),
    }
  })
  console.log('STATE ' + JSON.stringify(state))
  await page.evaluate(() => { location.hash = '#/channel/short' })
  // 等到真卡片（带标题的链接）出来，别把骨架屏当成内容
  await page.locator('a[href^="#/detail/sd-"]').first().waitFor({ timeout: 90000 })
  await page.waitForTimeout(1200)
  const cards = await page.locator('a[href^="#/detail/sd-"]').count()
  const shown = await page.locator('a[href^="#/detail/sd-"] .card__title, a[href^="#/detail/sd-"] img').count()
  console.log('CARDS ' + cards + ' WITH CONTENT ' + shown)
  await page.screenshot({ path: join(dir, 'short-channel.png') })
  expect(cards).toBeGreaterThan(10)
})
