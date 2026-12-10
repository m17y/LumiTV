import { describe, expect, it, vi } from 'vitest'
import { initialUserState, reduceUser } from '../src/main/state'
import {
  colorIntToHex,
  countBlockedDanmu,
  DanmuEngine,
  isDanmuBlocked,
  lowerBoundComment,
  normalizeBlockWords,
} from '../src/renderer/danmu-engine'
import type { DanmuTuple } from '../src/shared/api'

describe('DanmuEngine canvas layout, color modes, and block words', () => {
  const sampleComments: DanmuTuple[] = [
    [1.0, 1, 0xffffff, '第一条弹幕'],
    [1.1, 1, 0x79d4a1, '第二条弹幕'],
    [1.2, 5, 0xff0000, '顶部固定弹幕'],
    [1.3, 4, 0x00ff00, '底部固定弹幕'],
    [10.0, 1, 0xffffff, '十秒后的弹幕'],
  ]

  it('binary-searches comment start indices in O(log N)', () => {
    expect(lowerBoundComment(sampleComments, 0)).toBe(0)
    expect(lowerBoundComment(sampleComments, 1.15)).toBe(2)
    expect(lowerBoundComment(sampleComments, 10)).toBe(4)
    expect(lowerBoundComment(sampleComments, 99)).toBe(5)
    expect(colorIntToHex(0x79d4a1)).toBe('#79d4a1')
  })

  it('allocates non-overlapping lanes and resets cleanly on seek', () => {
    const engine = new DanmuEngine()
    engine.setComments(sampleComments, 0)
    const opts = { opacity: 0.85, fontSize: 22, area: 0.5, speed: 1 }

    const frame1 = engine.step(1.35, 1280, 720, opts)
    expect(frame1.length).toBe(4)

    const scrolls = frame1.filter(item => item.mode === 1)
    expect(scrolls).toHaveLength(2)
    expect(scrolls[0]!.lane).not.toBe(scrolls[1]!.lane)

    const topItem = frame1.find(item => item.mode === 5)!
    const bottomItem = frame1.find(item => item.mode === 4)!
    expect(topItem.y).toBeLessThan(bottomItem.y)
    expect(new Set(frame1.map(item => item.y)).size).toBe(frame1.length)

    // Seek forward to 9.9s -> old active items cleared, new comment spawns at 10.1s.
    engine.step(9.9, 1280, 720, opts)
    expect(engine.activeCount()).toBe(0)
    const frameAfterSeek = engine.step(10.1, 1280, 720, opts)
    expect(frameAfterSeek).toHaveLength(1)
    expect(frameAfterSeek[0]!.text).toBe('十秒后的弹幕')

    engine.dispose()
    expect(engine.activeCount()).toBe(0)
  })

  it('repositions active comments when the picture and font resize at the same playback time', () => {
    const engine = new DanmuEngine()
    engine.setComments(sampleComments, 0)
    const options = { opacity: 0.85, fontSize: 17, area: 0.5, speed: 1 }
    const before = engine.step(1.35, 390, 219, options).map(item => ({ ...item }))
    expect(before[0]!.y).toBe(12)

    const after = engine.step(1.35, 1280, 720, { ...options, fontSize: 22, speed: 1.5 })
    expect(after.map(item => item.text)).toEqual(before.map(item => item.text))
    expect(after[0]!.y).toBe(29)
    expect(new Set(after.map(item => item.y)).size).toBe(after.length)
    const scroll = after[0]!
    expect((1280 - scroll.x) / (1280 + scroll.width)).toBeCloseTo((390 - before[0]!.x) / (390 + before[0]!.width))
    expect(scroll.vx / (1280 + scroll.width)).toBeCloseTo(1.5 * before[0]!.vx / (390 + before[0]!.width))
    const fixedTop = after.find(item => item.mode === 5)!
    const fixedBottom = after.find(item => item.mode === 4)!
    expect(fixedTop.x + fixedTop.width / 2).toBeCloseTo(640)
    expect(fixedBottom.y + 22).toBeLessThanOrEqual(720 - 29)

    const letterboxed = engine.step(1.35, 794, 696, { ...options, topPadding: 60, bottomPadding: 80 })
    expect(letterboxed[0]!.y).toBe(60)
    const fullscreen = engine.step(1.35, 694, 390, { ...options, topPadding: 6, bottomPadding: 8 })
    expect(fullscreen[0]!.y).toBe(6)
  })

  it('removes rows that no longer fit when switching to a smaller display area', () => {
    const engine = new DanmuEngine()
    engine.setComments(Array.from({ length: 12 }, (_, i) => [1, 1, 0xffffff, `滚动弹幕 ${i}`]), 0)
    const options = { opacity: 0.85, fontSize: 17, area: 1, speed: 1 }
    const before = engine.step(1.1, 390, 219, options).length
    const after = engine.step(1.1, 390, 219, { ...options, area: 0.25 })

    expect(after.length).toBeLessThan(before)
    expect(after.length).toBeGreaterThan(0)
    expect(after.every(item => item.y + 17 <= 12 + (219 - 24) / 4)).toBe(true)
  })

  it('keeps fixed comments outside tall controls in compact players', () => {
    const engine = new DanmuEngine()
    engine.setComments([[1, 4, 0xffffff, '底部固定弹幕']], 0)
    const options = { opacity: 0.85, fontSize: 20, area: 1, speed: 1, topPadding: 12, bottomPadding: 88 }

    const visible = engine.step(1.1, 320, 140, options)
    expect(visible.map(item => item.y)).toEqual([12])
    expect(engine.step(1.1, 320, 140, { ...options, topPadding: 28 })).toHaveLength(0)
  })

  it('recolors all comments in full color and keeps each assigned color while it is active', () => {
    const roll = vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.99).mockReturnValue(0.5)
    const engine = new DanmuEngine()
    engine.setComments(sampleComments, 0)
    const options = { opacity: 0.85, fontSize: 22, area: 0.5, speed: 1 }
    try {
      const original = engine.step(1.35, 1280, 720, options).map(item => item.colorHex)
      expect(original).toEqual(['#ffffff', '#79d4a1', '#ff0000', '#00ff00'])

      const colorful = engine.step(1.4, 1280, 720, { ...options, colorMode: 'colorful' }).map(item => item.colorHex)
      expect(colorful.slice(0, 2)).toEqual(['#ff919e', '#f0a6e8'])
      expect(colorful.every((color, i) => color !== original[i] && color !== '#ffffff')).toBe(true)
      expect(engine.step(1.45, 1280, 720, { ...options, colorMode: 'colorful' }).map(item => item.colorHex)).toEqual(colorful)

      expect(engine.step(1.5, 1280, 720, { ...options, colorMode: 'white' }).map(item => item.colorHex)).toEqual(Array(4).fill('#ffffff'))
      expect(engine.step(1.55, 1280, 720, { ...options, colorMode: 'original' }).map(item => item.colorHex)).toEqual(original)
      expect(engine.step(1.6, 1280, 720, { ...options, colorMode: 'colorful' }).map(item => item.colorHex)).toEqual(colorful)
      expect(roll).toHaveBeenCalledTimes(4)
    } finally {
      roll.mockRestore()
    }
  })

  it('filters comments by custom block words at spawn time and prunes active items immediately', () => {
    const comments: DanmuTuple[] = [
      [1.0, 1, 0xffffff, '剧透警告：主角结局反转'],
      [1.1, 1, 0xffffff, '画面太震撼了'],
      [1.2, 5, 0xff8800, 'VIP 广告链接'],
      [2.0, 1, 0xffffff, '配乐真好听'],
    ]
    const normalized = normalizeBlockWords(['  剧透 ', 'vip', 'VIP', ''])
    expect(normalized).toEqual(['剧透', 'vip'])
    expect(isDanmuBlocked('不要剧透啊', normalized)).toBe(true)
    expect(isDanmuBlocked('免费 vip 福利', normalized)).toBe(true)
    expect(isDanmuBlocked('配乐真好听', normalized)).toBe(false)
    expect(countBlockedDanmu(comments, ['剧透', 'vip'])).toBe(2)

    const engine = new DanmuEngine()
    engine.setComments(comments, 0)

    // Spawn with initial block word: '剧透' and 'vip' are filtered out at spawn time.
    const f1 = engine.step(1.3, 1280, 720, { opacity: 0.85, fontSize: 22, area: 0.5, speed: 1, blockWords: ['剧透', 'VIP'] })
    expect(f1.map(i => i.text)).toEqual(['画面太震撼了'])

    // Add a new block word matching an already-active onscreen item -> pruned immediately.
    const f2 = engine.step(2.05, 1280, 720, { opacity: 0.85, fontSize: 22, area: 0.5, speed: 1, blockWords: ['剧透', 'VIP', '震撼'] })
    expect(f2.map(i => i.text)).toEqual(['配乐真好听'])
  })

  it('validates and persists danmuColorMode and danmuBlockWords in user state', () => {
    const base = initialUserState()
    const next = reduceUser(base, {
      type: 'settings',
      patch: { danmuColorMode: 'original', danmuBlockWords: ['  剧透 ', '广告', '剧透'] },
    })
    expect(next.settings.danmuColorMode).toBe('original')
    expect(next.settings.danmuBlockWords).toEqual(['剧透', '广告'])

    expect(() => reduceUser(base, {
      type: 'settings',
      patch: { danmuColorMode: 'neon' as never },
    })).toThrow('INVALID_INPUT')

    expect(() => reduceUser(base, {
      type: 'settings',
      patch: { danmuBlockWords: ['   '] },
    })).toThrow('INVALID_INPUT')

    expect(() => reduceUser(base, {
      type: 'settings',
      patch: { danmuBlockWords: Array.from({ length: 51 }, (_, i) => `词${i}`) },
    })).toThrow('INVALID_INPUT')
  })

  it('avoids the opening source-notice band and relocates active comments when it appears', () => {
    const comments: DanmuTuple[] = Array.from({ length: 8 }, (_, i) => [1 + i * 0.02, 1, 0xffffff, `弹幕 ${i}`])
    const engine = new DanmuEngine()
    engine.setComments(comments, 0)
    const lineHeight = Math.round(22 * 1.38)
    const avoidBand = { top: 88, bottom: 136 }
    const base = { opacity: 0.85, fontSize: 22, area: 0.5, speed: 1 }

    const active = engine.step(1.2, 1280, 720, { ...base, avoidBand })
    expect(active).toHaveLength(8)
    expect(active.every(item => item.y + lineHeight <= avoidBand.top || item.y >= avoidBand.bottom)).toBe(true)

    // Comments already in the notice band relocate out of it as soon as avoidBand becomes active.
    const engine2 = new DanmuEngine()
    engine2.setComments(comments.slice(0, 5), 0)
    const before = engine2.step(1.2, 1280, 720, base)
    expect(before.some(item => item.y + lineHeight > avoidBand.top && item.y < avoidBand.bottom)).toBe(true)
    const relocated = engine2.step(1.25, 1280, 720, { ...base, avoidBand })
    expect(relocated).toHaveLength(5)
    expect(relocated.every(item => item.y + lineHeight <= avoidBand.top || item.y >= avoidBand.bottom)).toBe(true)
  })
})
