import { chromium } from 'playwright'
const PW = 'lumi2026'
const BASE = 'http://127.0.0.1:7024'
const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })
const page = await ctx.newPage()

// 首次设置密码
await page.goto(BASE + '/admin', { waitUntil: 'domcontentloaded', timeout: 40000 }).catch(() => {})
await page.waitForTimeout(5000)
let t = await page.evaluate(() => document.body.innerText.replace(/\n+/g, ' | ').slice(0, 160))
console.log('entry:', page.url(), '|', t)

const inputs = page.locator('input')
const n = await inputs.count()
if (n >= 2 && t.includes('设置')) {
  for (let i = 0; i < n; i++) await inputs.nth(i).fill(PW)
  const b = page.getByRole('button', { name: /设置密码|确认|确定/ }).first()
  if (await b.count()) await b.click()
  await page.waitForTimeout(5000)
  console.log('after setup:', page.url())
} else if (n >= 1) {
  await inputs.first().fill(PW)
  await page.keyboard.press('Enter')
  await page.waitForTimeout(5000)
  console.log('after login:', page.url())
}

const routes = ['sites','site-resource','drives','cloud-drive','online-parser','iptv-resource','iptv-custom','live-room','ai-model','analytics','appearance','network-proxy','security','settings','plugin-settings','pancheck','pansou-app']
const out = []
for (const r of routes) {
  await page.goto(BASE + '/admin/' + r, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
  await page.waitForTimeout(2800)
  await page.screenshot({ path: '/tmp/omni-img/v144-' + r + '.png' })
  const txt = await page.evaluate(() => document.body.innerText.replace(/\n+/g, ' | ').slice(0, 200))
  out.push('[' + r + '] ' + txt)
}
console.log(out.join('\n'))
await browser.close()
