import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkVersions, readVersions, syncVersions } from '../scripts/versions.mjs'

describe('central version configuration', () => {
  it('reads one config and syncs desktop, Android, TV and iOS mirrors', () => {
    const directory = mkdtempSync(join(tmpdir(), 'panda-versions-'))
    try {
      writeFileSync(join(directory, 'versions.json'), JSON.stringify({
        desktop: { version: '9.8.7' },
        android: { version: '1.2.3', versionCode: 4 },
        tv: { version: '2.0.0', versionCode: 22 },
        ios: { version: '3.2.1', buildNumber: 9 },
      }))
      writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.0.0' }))
      writeFileSync(join(directory, 'package-lock.json'), JSON.stringify({ version: '0.0.0', packages: { '': { version: '0.0.0' } } }))
      mkdirSync(join(directory, 'ios'))
      writeFileSync(join(directory, 'ios/project.yml'), [
        'settings:',
        '  base:',
        '    MARKETING_VERSION: "0.0.0"',
        '    CURRENT_PROJECT_VERSION: "1"',
        '',
      ].join('\n'))

      const versions = readVersions(directory)
      expect(versions.tv.versionCode).toBe(22)
      expect(versions.ios.buildNumber).toBe(9)
      syncVersions(directory)
      expect(JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')).version).toBe('9.8.7')
      expect(JSON.parse(readFileSync(join(directory, 'package-lock.json'), 'utf8')).packages[''].version).toBe('9.8.7')
      expect(readFileSync(join(directory, 'ios/project.yml'), 'utf8')).toContain('MARKETING_VERSION: "3.2.1"')
      expect(readFileSync(join(directory, 'ios/project.yml'), 'utf8')).toContain('CURRENT_PROJECT_VERSION: "9"')
      expect(checkVersions(directory)).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('rejects malformed version config and stale mirrors', () => {
    const directory = mkdtempSync(join(tmpdir(), 'panda-versions-'))
    try {
      writeFileSync(join(directory, 'versions.json'), JSON.stringify({
        desktop: { version: 'bad' },
        android: { version: '1.2.3', versionCode: 0 },
        tv: { version: '1.2.0', versionCode: 21 },
        ios: { version: '1.2.3', buildNumber: 7 },
      }))
      expect(() => readVersions(directory)).toThrow(/desktop\.version/)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
