import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const all = /^(?:\.github\/workflows\/(?:build|ci|release)\.yml$|scripts\/(?:changed-targets|ci-release|versions)\b|versions\.json$)/
const playbackAssets = /^resources\/(?:play-sources\.json|rule-calibration\.json|search-|LICENSE-pinyin-pro\.txt)/
const notices = /^(?:LICENSE$|THIRD_PARTY_NOTICES\.md$|resources\/(?:licenses\/|(?:LICENSE-lucide\.txt|dependency-licenses\.json|third-party-sources\.txt)$))/
const nodeBuild = /^(?:package(?:-lock)?\.json|\.npmrc|tsconfig\.json)$/
const mobileWeb = /^src\/(?:mobile\/|renderer\/|shared\/|contract\/|main\/(?:data\/|danmu\/|playback\/|adult\.ts$)|copy[^/]*\.ts$)|^(?:vite\.mobile\.config\.ts|playwright(?:\.mobile)?\.config\.ts)$|^e2e\/mobile\./
const tvRules = /^src\/(?:contract\/|shared\/(?:rules\/|(?:custom-route-address|hls|playback-rules|source-rules|title-search)\.ts$)|main\/(?:adult\.ts$|data\/(?:normalize|taxonomy|hot-search)\.ts$|playback\/))/

export function changedTargets(paths, { allowEmpty = false } = {}) {
  const globalChange = (!allowEmpty && paths.length === 0) || paths.some(path => all.test(path) || notices.test(path))
  const mobile = globalChange || paths.some(path => mobileWeb.test(path) || playbackAssets.test(path) || nodeBuild.test(path))
  const localSourceRules = paths.includes('scripts/local-source-rules.ts')
  return {
    desktop: globalChange || localSourceRules || paths.some(path => nodeBuild.test(path) ||
      /^(?:src\/|resources\/|e2e\/|tests\/|(?:vite\.mobile|electron\.vite|playwright(?:\.mobile)?|vitest)\.config\.ts$|scripts\/(?:asar-check|check-rule-literals|generate-fixture-hls))/.test(path)),
    tv: globalChange || localSourceRules || paths.some(path => tvRules.test(path) || playbackAssets.test(path) ||
      /^(?:tv\/|src\/tvbox-runtime\/|src\/shared\/(?:js-spiders|tvbox-js-assets|tvbox-dom)\.ts$|vite\.tvbox\.config\.ts$|scripts\/export-tv-vectors\b|docs\/evidence\/manifest-)/.test(path)),
    android: mobile || paths.some(path => path.startsWith('android/')),
    ios: mobile || paths.some(path => path.startsWith('ios/') || path === 'scripts/install-xcodegen.sh'),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const paths = readFileSync(0, 'utf8').split(/\r?\n/).filter(Boolean)
  const targets = changedTargets(paths, { allowEmpty: process.argv.includes('--allow-empty') })
  process.stdout.write(Object.entries(targets).map(([platform, build]) => platform + '=' + build + '\n').join(''))
}
