import { describe, expect, it } from 'vitest'
import { lineChoices, lineHint } from '../src/renderer/player-model'

const playable = [{ key: 'a', name: '线路 A' }, { key: 'b', name: '线路 B' }]
const all = [{ key: 'a', name: '线路 A' }, { key: 'b', name: '线路 B' }, { key: 'c', name: '线路 C' }]

describe('lineChoices', () => {
  it('offers the routes that carry the episode first', () => {
    expect(lineChoices(playable, all)).toEqual([
      { key: 'a', name: '线路 A' },
      { key: 'b', name: '线路 B' },
      { key: 'c', name: '线路 C' },
    ])
  })

  // The picker disappears when its entries drop to one, which strands the viewer on the route they
  // just chose. Every enabled route has to stay reachable, even when only one carries the episode.
  it('keeps a single playable route among the others', () => {
    const choices = lineChoices([{ key: 'b', name: '线路 B' }], all)
    expect(choices.map(entry => entry.key)).toEqual(['b', 'a', 'c'])
  })

  it('falls back to the playable routes without a route list', () => {
    expect(lineChoices(playable)).toEqual(playable)
    expect(lineChoices([], undefined)).toEqual([])
  })

  it('carries each route latency through the picker', () => {
    const measured = [{ key: 'a', name: '线路 A', ms: 320 }, { key: 'b', name: '线路 B', carries: false }]
    expect(lineChoices(measured, measured)).toEqual(measured)
  })

  it('shows milliseconds, seconds and a missing-episode mark', () => {
    expect(lineHint({ ms: 320 })).toBe('320 ms')
    expect(lineHint({ ms: 0 })).toBe('1 ms')
    expect(lineHint({ ms: 1500 })).toBe('1.5 s')
    expect(lineHint({ carries: false })).toBe('无此片')
    expect(lineHint({})).toBeUndefined()
    // A route that answered without the episode says that, not how fast it answered.
    expect(lineHint({ carries: false, ms: 40 })).toBe('无此片')
  })

  it('does not repeat a route the catalogue already listed', () => {
    expect(lineChoices(playable, playable).map(entry => entry.key)).toEqual(['a', 'b'])
    expect(lineChoices([], all).map(entry => entry.key)).toEqual(['a', 'b', 'c'])
  })
})
