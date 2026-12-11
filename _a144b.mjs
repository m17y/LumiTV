import { chromium } from 'playwright'
const PW = 'lumi2026'
const BASE = 'http://127.0.0.1:7024'
const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })
const page = await ctx.newPage()

await page.goto(BASE + '/admin/sites', { waitUntil: 'domcontentloaded', timeout: 40000 }).catch(() => {})
await page.waitForTimeout(6000)
const inp = page.locator('input').first()
if (await inp.count()) { await inp.fill(PW); await page.keyboard.press('Enter') }
await page.waitForTimeout(6000)
await page.goto(BASE + '/admin/sites', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
await page.waitForTimeout(5000)
await page.screenshot({ path: '/tmp/omni-img/v144-sites.png' })
console.log('sites text:', await page.evaluate(() => document.body.innerText.replace(/\n+/g, ' | ').slice(0, 300)))

const css = await page.evaluate(() => {
  const g = (el, props) => el ? Object.fromEntries(props.map(p => [p, getComputedStyle(el)[p]])) : null
  const rootVars = {}
  for (const sheet of document.styleSheets) {
    try {
      for (const r of sheet.cssRules) {
        if (r.selectorText === ':root' || r.selectorText === '.dark' || r.selectorText === 'html') {
          for (const p of r.style) if (p.startsWith('--')) rootVars[p] = r.style.getPropertyValue(p).trim()
        }
      }
    } catch {}
  }
  const aside = document.querySelector('aside') || document.querySelector('[class*="sidebar"]')
  const card = document.querySelector('[class*="card"], .rounded-xl, .rounded-lg')
  const btn = document.querySelector('button[class*="bg-primary"], button[class*="primary"]')
  const active = document.querySelector('a[class*="bg-"][class*="text-"]')
  return {
    vars: Object.fromEntries(Object.entries(rootVars).slice(0, 40)),
    body: g(document.body, ['backgroundColor','color','fontFamily','fontSize']),
    aside: g(aside, ['backgroundColor','width','borderRightColor','padding']),
    card: g(card, ['backgroundColor','borderRadius','borderColor','boxShadow','padding']),
    btn: g(btn, ['backgroundColor','color','borderRadius','height','fontSize','fontWeight','padding']),
    nav: g(active, ['backgroundColor','color','borderRadius','fontSize','padding']),
  }
})
console.log('CSS:' + JSON.stringify(css).slice(0, 3000))
await browser.close()
