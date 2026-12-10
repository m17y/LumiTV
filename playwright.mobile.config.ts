import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  testMatch: 'mobile.spec.ts',
  workers: 1,
  use: { headless: true, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
  projects: [
    { name: 'mobile-chromium', use: { browserName: 'chromium' } },
    { name: 'mobile-webkit', use: { browserName: 'webkit' } },
  ],
  outputDir: '.tmp/e2e-results/mobile',
  preserveOutput: 'failures-only',
  reporter: [['list'], ['html', { outputFolder: '.tmp/playwright-report/mobile', open: 'never' }]],
})
