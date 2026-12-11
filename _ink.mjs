import { chromium } from 'playwright'
const PW = 'lumi2026'
const BASE = 'http://127.0.0.1:7024'
const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })
const page = await ctx.newPage()
const errs = []
page.on('pageerror', e => errs.push(String(e).slice(0, 90)))
await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded', timeout: 40000 }).catch(() => {})
await page.waitForTimeout(4500)
const inp = page.locator('input').first()
if (await inp.count()) { await inp.fill(PW); await page.keyboard.press('Enter') }
await page.waitForTimeout(7000)
await page.goto(BASE + '/admin/sites', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
await page.waitForTimeout(5000)
await page.screenshot({ path: '/tmp/omni-img/ink-admin.png' })

const probe = await page.evaluate(() => {
  const g = (el, ps) => el ? Object.fromEntries(ps.map(p => [p, getComputedStyle(el)[p]])) : null
  const btns = [...document.querySelectorAll('button')].slice(0, 12).map(b => ({
    t: (b.innerText || '').trim().slice(0, 6),
    bg: getComputedStyle(b).backgroundColor,
  }))
  return { body: g(document.body, ['backgroundColor','color']), btns }
})
console.log('body:', JSON.stringify(probe.body))
console.log('buttons:', JSON.stringify(probe.btns))
console.log('errors:', errs.slice(0, 3))
await browser.close()
