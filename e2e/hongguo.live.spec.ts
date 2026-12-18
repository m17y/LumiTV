import { test, expect, _electron, type ElectronApplication, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

let app: ElectronApplication, page: Page, dir: string

test.beforeEach(async ({}, info) => {
  dir = resolve('.tmp/hongguo-live', info.title.replace(/[^a-z0-9]/gi, '-').slice(0, 50) + '-' + Date.now())
  mkdirSync(dir, { recursive: true })
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'LUMI_E2E_NETWORK_ORIGIN', 'LUMI_SOURCE_CONFIG', 'ELECTRON_RENDERER_URL']) delete env[key]
  env.LUMI_USER_DATA_DIR = join(dir, 'user-data')
  app = await _electron.launch({ args: [process.cwd()], env, cwd: process.cwd(), timeout: 30000 })
  page = await app.firstWindow()
  await page.locator('.topbar').waitFor()
})

test.afterEach(async () => { await app?.close() })

test('the Hongguo tab sits right after 短剧 and lists real dramas', async () => {
  const labels = await page.locator('.nav .nav__item').allInnerTexts()
  console.log('NAV ' + JSON.stringify(labels))
  const short = labels.indexOf('短剧')
  expect(short).toBeGreaterThanOrEqual(0)
  // 红果是自成一栏的：紧跟在短剧后面，不是豆瓣的某个分类。
  expect(labels[short + 1]).toBe('红果')

  const info = await page.evaluate(async () => {
    const api = (window as any).lumi.hongguo
    const list = await api.list('real-drama', 1)
    const first = list.series[0]
    const detail = await api.detail(first.id)
    return {
      count: list.series.length,
      total: list.total,
      totalPages: list.totalPages,
      first: { id: first.id, title: first.title, episodes: first.episodes, free: first.freeEpisodes, cover: first.cover },
      detail: { title: detail.title, previews: detail.previews.length, url: detail.previews[0]?.url ?? '' },
    }
  })
  console.log('HONGGUO ' + JSON.stringify(info))
  expect(info.count).toBeGreaterThan(10)
  expect(info.total).toBeGreaterThan(100)
  expect(info.first.title.length).toBeGreaterThan(0)
  // 封面和试看都得是本机服务的地址：内容策略不放行远程图片和媒体。
  expect(info.first.cover).toMatch(/^http:\/\/127\.0\.0\.1:/)
  expect(info.detail.previews).toBeGreaterThan(0)
  expect(info.detail.url).toMatch(/^http:\/\/127\.0\.0\.1:/)

  // 本机服务转出来的试看片段要真的是 mp4，不是上游的空响应。
  const head = await page.request.get(info.detail.url, { headers: { Range: 'bytes=0-1023' } })
  console.log('PREVIEW ' + head.status() + ' ' + (head.headers()['content-type'] ?? '') + ' ' + (head.headers()['content-length'] ?? ''))
  expect(head.status()).toBeLessThan(300)
  expect(head.headers()['content-type'] ?? '').toContain('video')

  await page.evaluate(() => { location.hash = '#/hongguo' })
  await page.locator('.card').first().waitFor({ timeout: 60000 })
  const cards = await page.locator('.card').count()
  console.log('CARDS ' + cards)
  await page.screenshot({ path: join(dir, 'hongguo.png') })
  expect(cards).toBeGreaterThan(5)

  // 点卡片会立刻换路由，元素随即被卸掉，Playwright 的重试会白等到超时；等地址变就行。
  await page.locator('.card__link').first().click({ timeout: 5000 }).catch(() => {})
  await page.waitForFunction(() => location.hash.startsWith('#/hongguo/'), undefined, { timeout: 15000 })
  await page.locator('.hongguo__video').waitFor({ timeout: 60000 })
  await page.waitForTimeout(1500)
  const playing = await page.evaluate(() => {
    const video = document.querySelector('video')
    return video ? { src: video.currentSrc.slice(0, 60), ready: video.readyState, duration: video.duration } : null
  })
  console.log('VIDEO ' + JSON.stringify(playing))
  await page.screenshot({ path: join(dir, 'hongguo-detail.png') })
  expect(playing?.ready ?? 0).toBeGreaterThan(0)
})
