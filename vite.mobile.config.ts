import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import cascadeLayers from '@csstools/postcss-cascade-layers'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import licenseInventory from './resources/dependency-licenses.json'

const rootDir = resolve(__dirname)
const mobileRoot = resolve(rootDir, 'src/mobile')
const outDir = resolve(rootDir, 'dist-mobile')

const BUNDLED_RESOURCES = [
  'live-sources.json',
  'live/curated.m3u',
  'play-sources.json',
  'rule-calibration.json',
  'search-initials.json',
  'search-titles.tsv',
]

function copyMobileResources(): Plugin {
  return {
    name: 'lumi-copy-mobile-resources',
    closeBundle() {
      const target = resolve(outDir, 'resources')
      mkdirSync(target, { recursive: true })
      for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
        copyFileSync(resolve(rootDir, file), resolve(target, file))
      }
      const electronLicense = resolve(rootDir, 'resources/licenses/electron')
      cpSync(resolve(rootDir, 'resources/licenses'), resolve(target, 'licenses'), {
        recursive: true,
        filter: source => source !== electronLicense,
      })
      writeFileSync(resolve(target, 'dependency-licenses.json'), JSON.stringify(
        licenseInventory.filter(dependency => dependency.name !== 'electron'), null, 2,
      ))
      for (const file of [
        ...BUNDLED_RESOURCES, 'third-party-sources.txt', 'LICENSE-lucide.txt', 'LICENSE-pinyin-pro.txt',
      ]) {
        const to = resolve(target, file)
        mkdirSync(dirname(to), { recursive: true })
        copyFileSync(resolve(rootDir, 'resources', file), to)
      }
      // 红果实验：手机上跑的是桌面同一份 Go wasm。包里直接放没压缩的 wasm，
      // 老一点的 iOS（15）没有 DecompressionStream，不能在 WebView 里解 gz。
      writeFileSync(
        resolve(outDir, 'hongguo.wasm'),
        gunzipSync(readFileSync(resolve(rootDir, 'src/main/hongguo/hongguo.wasm.gz'))),
      )
    },
  }
}

export default defineConfig({
  root: mobileRoot,
  base: './',
  plugins: [react(), copyMobileResources()],
  css: { postcss: { plugins: [cascadeLayers()] } },
  resolve: {
    alias: [
      {
        find: /.*\/main\/danmu\/http(?:\.ts)?$/,
        replacement: resolve(rootDir, 'src/mobile/danmu-http.ts'),
      },
      {
        find: /.*\/main\/danmu\/codec(?:\.ts)?$/,
        replacement: resolve(rootDir, 'src/mobile/danmu-codec.ts'),
      },
      {
        find: /^\.\.\/http$/,
        replacement: resolve(rootDir, 'src/mobile/danmu-http.ts'),
      },
      {
        find: /^\.\.\/codec$/,
        replacement: resolve(rootDir, 'src/mobile/danmu-codec.ts'),
      },
      {
        find: /^\.\/codec$/,
        replacement: resolve(rootDir, 'src/mobile/danmu-codec.ts'),
      },
    ],
  },
  build: {
    outDir,
    emptyOutDir: true,
    target: ['safari15', 'chrome87'],
    minify: 'esbuild',
    assetsInlineLimit: 0,
    rollupOptions: {
      output: {
        assetFileNames: 'assets/[name]-[hash][extname]',
        chunkFileNames: 'assets/[name]-[hash].js',
        entryFileNames: 'assets/[name]-[hash].js',
      },
    },
  },
})
