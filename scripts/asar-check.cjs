const asar = require('@electron/asar')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const file = process.argv[2]
const entries = asar.listPackage(file).map(entry => entry.replaceAll('\\', '/'))
const sourcesPath = 'resources/play-sources.json'
if (!entries.includes('/' + sourcesPath) || !asar.extractFile(file, sourcesPath).equals(readFileSync(sourcesPath))) {
  throw new Error('Missing or invalid bundled default source manifest')
}
// 直播源清单是 GitHub 拉不到时的唯一指望（国内基本都在这个分支上），缺了就等于首发即空列表。
const livePath = 'resources/live-sources.json'
if (!entries.includes('/' + livePath) || !asar.extractFile(file, livePath).equals(readFileSync(livePath))) {
  throw new Error('Missing or invalid bundled live source manifest')
}
for (const path of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'resources/licenses/AGPL-3.0.txt', 'resources/third-party-sources.txt']) {
  if (!asar.extractFile(file, join(...path.split('/'))).equals(readFileSync(path))) {
    throw new Error('Incomplete packaged license notice: ' + path)
  }
}
const bad = entries.filter(e => /node_modules|[\/]design[\/](mock|art|preview)|fixtures|[\/]tests[\/]|[\/]e2e[\/]|[\/]scripts[\/]|\.map$|\.tmp/.test(e))
console.log(`asar entries: ${entries.length}; node_modules / design mock·art·preview / fixtures / tests / e2e / scripts / source maps / .tmp: ${bad.length}`)
if (bad.length) {
  console.error(bad.join('\n'))
  process.exitCode = 1
}
const titles = asar.extractFile(file, 'resources/search-titles.tsv').toString('utf8')
const initials = JSON.parse(asar.extractFile(file, 'resources/search-initials.json').toString('utf8'))
if (!titles.startsWith('# Lumi title index v1') || initials.version !== 1) throw new Error('Packaged title search resources are invalid')
console.log(`title search resources: ${Buffer.byteLength(titles)} bytes; dictionary v${initials.version}`)
