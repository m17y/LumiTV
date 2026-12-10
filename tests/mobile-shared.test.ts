import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { md5Hex, sha256Hex, toBase64Url, utf8ToBase64 } from '../src/shared/hash'
import { resolveFormFactor, isMobilePlatform, isAppleMobile } from '../src/renderer/device'
import { initialUserState, parseUserState, reduceUser } from '../src/shared/user-state'

describe('pure hash helpers parity with Node crypto', () => {
  const vectors = ['', 'abc', 'Panda 影视 弹幕 123', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(128)]

  it('matches node:crypto md5 on ASCII, boundary lengths, and UTF-8', () => {
    for (const input of vectors) {
      const expected = createHash('md5').update(input, 'utf8').digest('hex')
      expect(md5Hex(input)).toBe(expected)
    }
  })

  it('matches node:crypto sha256 on ASCII, boundary lengths, and UTF-8', () => {
    for (const input of vectors) {
      const expected = createHash('sha256').update(input, 'utf8').digest('hex')
      expect(sha256Hex(input)).toBe(expected)
    }
  })

  it('encodes base64 and base64url identically to Buffer', () => {
    const sample = 'https://img9.doubanio.com/view/photo/s_ratio_poster/public/p2912345678.jpg?a=1&b=中文'
    expect(utf8ToBase64(sample)).toBe(Buffer.from(sample, 'utf8').toString('base64'))
    expect(toBase64Url(sample)).toBe(Buffer.from(sample, 'utf8').toString('base64url'))
  })
})

describe('mobile & tablet form-factor detection', () => {
  it('keeps desktop platforms on desktop layout regardless of window width', () => {
    expect(isMobilePlatform('win32')).toBe(false)
    expect(isMobilePlatform('darwin')).toBe(false)
    expect(isMobilePlatform('linux')).toBe(false)
    expect(resolveFormFactor('win32', 1280, 800)).toBe('desktop')
    expect(resolveFormFactor('darwin', 600, 800)).toBe('desktop')
  })

  it('maps iPhone and Android phones (portrait & landscape) to phone form factor', () => {
    expect(isMobilePlatform('ios')).toBe(true)
    expect(isAppleMobile('ios')).toBe(true)
    expect(resolveFormFactor('ios', 390, 844)).toBe('phone')
    expect(resolveFormFactor('ios', 844, 390)).toBe('phone')
    expect(resolveFormFactor('android', 412, 915)).toBe('phone')
    expect(resolveFormFactor('android', 915, 412)).toBe('phone')
  })

  it('maps iPad and Android tablets to tablet form factor', () => {
    expect(isAppleMobile('ipados')).toBe(true)
    expect(resolveFormFactor('ipados', 820, 1180)).toBe('tablet')
    expect(resolveFormFactor('ipados', 1180, 820)).toBe('tablet')
    expect(resolveFormFactor('ipados', 1366, 1024)).toBe('tablet')
    expect(resolveFormFactor('android', 800, 1280)).toBe('tablet')
    expect(resolveFormFactor('android', 1280, 800)).toBe('tablet')
    expect(resolveFormFactor('android', 617, 1097)).toBe('tablet')
    expect(resolveFormFactor('android', 1097, 617)).toBe('tablet')
    expect(resolveFormFactor('android', 600, 960)).toBe('tablet')
    expect(resolveFormFactor('android', 599, 960)).toBe('phone')
  })
})

describe('shared user state reducer', () => {
  it('round-trips favorites, history, searches, and settings cleanly', () => {
    let state = initialUserState()
    state = reduceUser(state, { type: 'favorite', id: 'db-1292052' })
    state = reduceUser(state, { type: 'search:add', query: '繁花' })
    state = reduceUser(state, { type: 'settings', patch: { danmuEnabled: false, speed: 1.5 } })
    const parsed = parseUserState(JSON.stringify(state))
    expect(parsed.favorites).toEqual(['db-1292052'])
    expect(parsed.searches).toEqual(['繁花'])
    expect(parsed.settings.danmuEnabled).toBe(false)
    expect(parsed.settings.speed).toBe(1.5)
  })
})
