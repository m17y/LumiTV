import { chromium } from 'playwright'
const PW = 'lumi2026'
const BASE = 'http://127.0.0.1:7024'
const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })
const page = await ctx.newPage()
await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded', timeout: 40000 }).catch(() => {})
await page.waitForTimeout(4500)
console.log('title:', await page.title())
const inp = page.locator('input').first()
if (await inp.count()) { await inp.fill(PW); await page.keyboard.press('Enter') }
await page.waitForTimeout(7000)
await page.screenshot({ path: '/tmp/omni-img/lumi-home.png' })
console.log('home:', await page.evaluate(() => document.body.innerText.replace(/\n+/g, ' | ').slice(0, 200)))

await page.goto(BASE + '/admin/sites', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
await page.waitForTimeout(4500)
await page.screenshot({ path: '/tmp/omni-img/lumi-admin.png' })
console.log('admin:', await page.evaluate(() => document.body.innerText.replace(/\n+/g, ' | ').slice(0, 220)))

const css = await page.evaluate(() => {
  const g = (el, ps) => el ? Object.fromEntries(ps.map(p => [p, getComputedStyle(el)[p]])) : null
  const btn = document.querySelector('button[class*="bg-primary"], button[class*="primary"]')
  return { body: g(document.body, ['backgroundColor','color','fontFamily']), btn: g(btn, ['backgroundColor','color','borderRadius','height','fontSize','fontWeight']) }
})
console.log('CSS:' + JSON.stringify(css))
await browser.close()
