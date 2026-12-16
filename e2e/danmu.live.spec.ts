import { test, expect, _electron, type ElectronApplication, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { clickPlayerControl, clickPlayerLocator, playing, screenshot } from './quality-desktop'

/**
 * 弹幕走的是真网络：自动匹配要在观众什么都不做的时候就出画面，
 * 观众挑过的线路也要跟着这部剧的每一集走。
 */

let app: ElectronApplication, page: Page, dir: string

const painted = () => page.evaluate(() => {
  const canvas = document.querySelector('canvas.player__danmu') as HTMLCanvasElement | null
  if (!canvas) return 0
  const ctx = canvas.getContext('2d')
  if (!ctx || !canvas.width || !canvas.height) return 0
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
  let count = 0
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 0) count++
  return count
})

test.beforeEach(async ({}, info) => {
  dir = resolve('.tmp/quality-live', 'danmu-' + info.title.replace(/[^a-z0-9]/gi, '-').slice(0, 40) + '-' + Date.now())
  mkdirSync(dir, { recursive: true })
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'LUMI_E2E_NETWORK_ORIGIN', 'LUMI_SOURCE_CONFIG', 'ELECTRON_RENDERER_URL']) delete env[key]
  env.LUMI_USER_DATA_DIR = join(dir, 'user-data')
  app = await _electron.launch({ args: ['--disable-audio-output', process.cwd()], env, cwd: process.cwd(), timeout: 40000 })
  page = await app.firstWindow()
  await page.locator('.topbar').waitFor({ timeout: 40000 })
})

test.afterEach(async ({}, info) => {
  if (!app) return
  if (info.status !== info.expectedStatus) await screenshot(page, join(dir, 'failure.png')).catch(() => {})
  await app.close()
})

test('danmu is already playing when the player opens, without a manual search', async () => {
  test.setTimeout(180000)
  const rows = await page.evaluate(() => window.lumi.data.search('三体').then(list => list.map(({ id, title, type }) => ({ id, title, type }))))
  const target = rows.find(row => row.title === '三体' && row.type === 'tv') ?? rows[0]
  expect(target).toBeTruthy()
  await page.evaluate(workId => { location.hash = '#/detail/' + workId }, target.id)
  await page.locator('.detail__actions').waitFor({ timeout: 60000 })
  await page.locator('.detail__actions a[href^="#/play/' + target.id + '"]').first().click()
  await playing(page, 2, 120000)
  await expect.poll(painted, { timeout: 30000 }).toBeGreaterThan(0)
  await screenshot(page, join(dir, 'danmu-auto.png'))
})

test('a picked danmu source keeps every later episode of the same show', async () => {
  test.setTimeout(240000)
  const rows = await page.evaluate(() => window.lumi.data.search('庆余年 第一季').then(list => list.map(({ id, title }) => ({ id, title }))))
  const target = rows.find(row => row.title === '庆余年 第一季') ?? rows[0]
  await page.evaluate(workId => { location.hash = '#/detail/' + workId }, target.id)
  await page.locator('.detail__actions').waitFor({ timeout: 60000 })
  await page.locator('.detail__actions a[href^="#/play/' + target.id + '"]').first().click()
  await playing(page, 2, 120000)
  await clickPlayerLocator(page, page.locator('.player__danmu-cfg'))
  const chips = page.locator('.danmu-pop__sources button')
  await chips.first().waitFor({ timeout: 20000 })
  const label = ((await chips.nth(1).textContent()) ?? '').trim().replace(/\s+/g, ' ').trim()
  await chips.nth(1).click()
  // 列表顺序不该因为"选中"而跳动：还是原来那个位置上的那一条。
  await expect(page.locator('.danmu-pop__sources button', { hasText: label }).first()).toHaveAttribute('aria-pressed', 'true', { timeout: 15000 })
  await screenshot(page, join(dir, 'danmu-picked.png'))

  await page.keyboard.press('Escape')
  await clickPlayerControl(page, '下一集')
  await expect.poll(() => page.evaluate(() => location.hash)).toContain(target.id + '/2')
  await playing(page, 2, 120000)
  await clickPlayerLocator(page, page.locator('.player__danmu-cfg'))
  // 同一部剧换集，挑过的线路还得是挑过的那条。
  await expect(page.locator('.danmu-pop__sources button', { hasText: label }).first()).toHaveAttribute('aria-pressed', 'true', { timeout: 20000 })
  await screenshot(page, join(dir, 'danmu-kept.png'))
})
