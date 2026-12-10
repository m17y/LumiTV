import { describe, expect, it } from 'vitest'
import { lineChoices } from '../src/renderer/player-model'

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

  it('does not repeat a route the catalogue already listed', () => {
    expect(lineChoices(playable, playable).map(entry => entry.key)).toEqual(['a', 'b'])
    expect(lineChoices([], all).map(entry => entry.key)).toEqual(['a', 'b', 'c'])
  })
})
