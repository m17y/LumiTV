import { readFileSync } from 'node:fs'
import { parseSourceRules } from '../src/shared/source-rules'

export function loadSourceRules(path = process.env.PANDA_SOURCE_CONFIG ?? 'resources/play-sources.json') {
  return parseSourceRules(readFileSync(path, 'utf8'))
}
