import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWriteAsync } from '../state'
import { getText } from './network'
import { parseSourceRules, RemoteSourceRules, SOURCE_RULES_CACHE, SOURCE_RULES_MAX_BYTES, SOURCE_RULES_TIMEOUT_MS, SOURCE_RULES_URLS, validSourceRulesText } from '../../shared/source-rules'
import { firstAnswer } from '../../shared/first-answer'
import type { SourceRules } from '../../shared/playback-rules'

async function readOptional(path: string) {
  try { return await readFile(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export function desktopSourceRules(userDir: string, bundledPath: string, updated: () => void) {
  const explicit = process.env.LUMI_SOURCE_CONFIG
  if (explicit) {
    let rules: Promise<SourceRules> | undefined
    return { load: () => rules ??= readFile(explicit, 'utf8').then(parseSourceRules).catch(error => { rules = undefined; throw error }) }
  }
  const cachePath = join(userDir, SOURCE_RULES_CACHE + '.json')
  return new RemoteSourceRules({
    download: () => firstAnswer(SOURCE_RULES_URLS, async (url, signal) => {
      const text = (await getText(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(SOURCE_RULES_TIMEOUT_MS)]),
        headers: { Accept: 'application/json' },
        followRedirects: false,
      }, SOURCE_RULES_MAX_BYTES)).text
      return validSourceRulesText(text)
    }),
    read: () => readOptional(cachePath),
    override: () => readOptional(join(userDir, 'play-sources.json')),
    bundled: () => readFile(bundledPath, 'utf8'),
    write: text => atomicWriteAsync(cachePath, text),
    updated,
    report: error => console.info('[source rules]', error instanceof Error ? error.message : String(error)),
  })
}
