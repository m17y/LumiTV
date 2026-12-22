import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { copyFileSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
export default defineConfig({
  // linkedom 把 canvas 声明为可选 peer 依赖（仅 <canvas> 渲染用），其 commonjs/canvas.cjs
  // 用 try/catch 包住 require('canvas') 并在失败时退回内置 shim。
  // 若让打包器去解析，Vite 会把它替换成「加载即抛错」的桩，主进程启动直接崩。
  // 保持 external 才能真正走 linkedom 的 fallback 分支，也避免拖入原生 cairo 依赖。
  main: { build: { externalizeDeps: false, rollupOptions: { external: ['canvas'] } }, plugins: [{ name: 'lumi-tvbox-wasm', closeBundle() {
    const target = resolve(__dirname, 'out/main')
    mkdirSync(target, { recursive: true })
    copyFileSync(resolve(__dirname, 'node_modules/@jitl/quickjs-wasmfile-release-asyncify/dist/emscripten-module.wasm'), resolve(target, 'tvbox.wasm'))
    // 红果实验：openhongguo 的 Go wasm（gzip 过的，加载时现场解开）。
    copyFileSync(resolve(__dirname, 'src/main/hongguo/hongguo.wasm.gz'), resolve(target, 'hongguo.wasm.gz'))
  } }] },
  preload: { build: { externalizeDeps: false } },
  renderer: {
    plugins: [react()],
    build: { minify: 'esbuild', assetsInlineLimit: 0, rollupOptions: { output: { assetFileNames: 'assets/[name]-[hash][extname]' } } }
  }
})
