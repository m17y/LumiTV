#!/usr/bin/env node
/**
 * Guards the Android phone shell's Kotlin runtime copy list.
 *
 * The phone and tablet app does not compile the whole TV module: it copies an explicit list of
 * files from `tv/app/src/main/java` into `build/generated/tvbox-runtime`. Adding a Kotlin file to
 * the shared runtime and forgetting that list compiles fine on the TV target and fails only on the
 * phone target, which is a slow way to find out (it costs a full CI round trip).
 *
 * This check fails fast instead: every Kotlin file in the shared runtime directories must be listed.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname
const GRADLE = join(ROOT, 'android/app/build.gradle.kts')
const TV_SOURCES = join(ROOT, 'tv/app/src/main/java')

/**
 * Directories whose every Kotlin file belongs to the shared runtime.
 *
 * `model/` is deliberately absent: it mixes the shared JSON codec with TV-only rule models, so
 * "everything here is shared" is false there. `net/` and `storage/` are the layers the phone shell
 * genuinely reuses in full — a new file in either is exactly what this guard exists to catch.
 */
const SHARED_DIRECTORIES = [
  'app/lumi/tv/net',
  'app/lumi/tv/storage',
]

const gradle = readFileSync(GRADLE, 'utf8')
const match = gradle.match(/val runtimeFiles = listOf\(([\s\S]*?)\)\s*\+\s*listOf\(/)
if (!match) {
  console.error('check:android-runtime: cannot locate the runtimeFiles list in android/app/build.gradle.kts')
  process.exit(1)
}

const listed = new Set(
  [...match[1].matchAll(/"([^"]+\.(?:kt|java))"/g)].map(found => found[1]),
)

const missing = []
for (const directory of SHARED_DIRECTORIES) {
  for (const name of readdirSync(join(TV_SOURCES, directory))) {
    if (!name.endsWith('.kt')) continue
    const path = `${directory}/${name}`
    if (!statSync(join(TV_SOURCES, path)).isFile()) continue
    if (!listed.has(path)) missing.push(path)
  }
}

const absent = [...listed].filter(path => {
  try {
    return !statSync(join(TV_SOURCES, path)).isFile()
  } catch {
    return true
  }
})

if (absent.length) {
  console.error('check:android-runtime: the copy list names files that do not exist:')
  for (const path of absent) console.error(`  ${path}`)
  process.exit(1)
}

if (missing.length) {
  console.error('check:android-runtime: shared runtime files are missing from the Android phone copy list:')
  for (const path of missing) console.error(`  ${path}`)
  console.error('')
  console.error('Add them to runtimeFiles in android/app/build.gradle.kts, or the phone build fails with')
  console.error('Unresolved reference errors while the TV build stays green.')
  process.exit(1)
}

console.log(`Android runtime copy list covers ${SHARED_DIRECTORIES.length} shared directories (${listed.size} files).`)
