import { test, expect, _electron, type ElectronApplication, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

let app: ElectronApplication, page: Page, dir: string

test.beforeEach(async ({}, info) => {
  dir = resolve('.tmp/hongguo-experimental', info.title.replace(/[^a-z0-9]/gi, '-').slice(0, 50) + '-' + Date.now())
  mkdirSync(dir, { recursive: true })
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'LUMI_E2E_NETWORK_ORIGIN', 'LUMI_SOURCE_CONFIG', 'ELECTRON_RENDERER_URL']) delete env[key]
  env.LUMI_USER_DATA_DIR = join(dir, 'user-data')
  app = await _electron.launch({ args: [process.cwd()], env, cwd: process.cwd(), timeout: 30000 })
  page = await app.firstWindow()
  await page.locator('.topbar').waitFor()
})

test.afterEach(async () => { await app?.close() })

test('desktop setting 红果实验 unlocks full-episode playback through the local decrypted file', async () => {
  await page.evaluate(() => { location.hash = '#/settings' })
  const toggle = page.getByRole('switch', { name: '红果实验：播全集' })
  await toggle.waitFor({ timeout: 15000 })
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect(toggle).toBeChecked()
  await page.screenshot({ path: join(dir, 'settings.png') })

  await page.evaluate(() => { location.hash = '#/hongguo' })
  await page.locator('.card').first().waitFor({ timeout: 60000 })
  await page.locator('.card__link').first().click({ timeout: 5000 }).catch(() => {})
  await page.waitForFunction(() => location.hash.startsWith('#/hongguo/'), undefined, { timeout: 15000 })
  const start = page.getByRole('button', { name: /播放第 1 集/ })
  await start.waitFor({ timeout: 60000 })
  await start.click()
  await page.locator('.hongguo__video').waitFor({ timeout: 120000 })
  await page.waitForFunction(() => {
    const video = document.querySelector('video')
    return !!video && video.readyState >= 1 && video.duration > 30
  }, undefined, { timeout: 120000 })
  const playing = await page.evaluate(() => {
    const video = document.querySelector('video')!
    return { src: video.currentSrc.slice(0, 48), ready: video.readyState, duration: video.duration }
  })
  console.log('EXPERIMENTAL VIDEO ' + JSON.stringify(playing))
  expect(playing.src).toMatch(/^http:\/\/127\.0\.0\.1:/)
  expect(playing.duration).toBeGreaterThan(30)
  await page.screenshot({ path: join(dir, 'player.png') })
})
