import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import licenses from './resources/dependency-licenses.json'

const root = resolve(__dirname)
const outDir = resolve(root, 'dist-tvbox')
export default defineConfig({
  root: resolve(root, 'src/tvbox-runtime'), base: './',
  plugins: [{ name: 'tvbox-runtime-notices', closeBundle() {
    const target = resolve(outDir, 'legal')
    mkdirSync(target, { recursive: true })
    cpSync(resolve(root, 'resources/licenses'), resolve(target, 'licenses'), {
      recursive: true, filter: file => file !== resolve(root, 'resources/licenses/electron'),
    })
    const inventory = licenses.filter(row => row.name !== 'electron')
    writeFileSync(resolve(target, 'dependency-licenses.json'), JSON.stringify(inventory, null, 2))
    writeFileSync(resolve(target, 'runtime-licenses.txt'), inventory.map(row =>
      row.name + ' ' + row.version + ' · ' + row.license + '\n\n' + row.files.map(file =>
        readFileSync(resolve(root, 'resources', file), 'utf8').trim()).join('\n\n')).join('\n\n────────────\n\n'))
  } }],
  build: { outDir, emptyOutDir: true, target: 'chrome87', assetsInlineLimit: 0 },
})
