import { test, expect, _electron, type ElectronApplication, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

let app: ElectronApplication, page: Page, dir: string

test.beforeEach(async ({}, info) => {
  dir = resolve('.tmp/hongguo-img', info.title.replace(/[^a-z0-9]/gi, '-').slice(0, 50) + '-' + Date.now())
  mkdirSync(dir, { recursive: true })
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'LUMI_E2E_NETWORK_ORIGIN', 'LUMI_SOURCE_CONFIG', 'ELECTRON_RENDERER_URL']) delete env[key]
  env.LUMI_USER_DATA_DIR = join(dir, 'user-data')
  app = await _electron.launch({ args: [process.cwd()], env, cwd: process.cwd(), timeout: 30000 })
  page = await app.firstWindow()
  await page.locator('.topbar').waitFor()
})

test.afterEach(async () => { await app?.close() })

test('covers actually arrive through the local relay', async () => {
  await page.evaluate(() => { location.hash = '#/hongguo' })
  await page.locator('.card').first().waitFor({ timeout: 60000 })
  const cover = await page.locator('.card__img').first().getAttribute('src')
  console.log('COVER ' + cover)
  const direct = await page.request.get(cover!)
  console.log('COVER HTTP ' + direct.status() + ' ' + (direct.headers()['content-type'] ?? '') + ' ' + direct.body().then(b => b.length))
  await page.waitForTimeout(4000)
  const state = await page.evaluate(() => {
    const images = [...document.querySelectorAll('.card__img')]
    return images.slice(0, 6).map(image => ({ complete: (image as HTMLImageElement).complete, width: (image as HTMLImageElement).naturalWidth, loaded: image.hasAttribute('data-loaded') }))
  })
  console.log('IMAGES ' + JSON.stringify(state))
  await page.screenshot({ path: join(dir, 'covers.png') })
  expect(state.every(entry => entry.width > 0)).toBe(true)
})
