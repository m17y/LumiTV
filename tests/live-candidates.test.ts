import { describe, expect, it, vi } from 'vitest'
import { pickLiveCandidate, type CandidateContext } from '../src/shared/live-candidates'
import type { LiveCatalogue, LiveSourceView } from '../src/shared/api'

const sourceView = (over: Partial<LiveSourceView>): LiveSourceView => ({
  id: 's1', name: '源一', url: 'http://a.test/l.m3u', channelCount: 3, groupCount: 1,
  enabled: true, active: false, builtin: true, ...over,
})

const catalogue = (sourceId: string, channels: { id: string; name: string; lineCount: number }[]): LiveCatalogue => ({
  sourceId,
  sourceName: sourceId,
  groups: [],
  channels: channels.map((channel, index) => ({ group: '央视频道', logo: '', number: index + 1, ...channel })),
})

const CHANNEL = { id: 'c1', name: '湖南卫视', lineCount: 2 }

const context = (sources: LiveSourceView[], start = 0): CandidateContext => ({
  channel: CHANNEL,
  sources,
  start,
})

describe('choosing the next address for a channel', () => {
  it('walks its own lines first, starting where the viewer left off', async () => {
    const load = vi.fn()
    expect(await pickLiveCandidate(context([sourceView({ active: true })], 1), [], load)).toMatchObject({ line: 1, sourceId: '' })
    expect(await pickLiveCandidate(context([sourceView({ active: true })], 1), ['c1:1'], load)).toMatchObject({ line: 0, sourceId: '' })
    expect(load).not.toHaveBeenCalled()
  })

  it('borrows the same station from another source once its own lines are spent', async () => {
    const sources = [sourceView({ id: 'main', active: true }), sourceView({ id: 'backup' })]
    const load = vi.fn(async () => catalogue('backup', [{ id: 'b1', name: '湖南卫视', lineCount: 2 }]))
    const next = await pickLiveCandidate(context(sources), ['c1:0', 'c1:1'], load)
    expect(next).toEqual({ sourceId: 'backup', channelId: 'b1', line: 0, key: 'backup:b1:0' })
    expect(load).toHaveBeenCalledWith('backup')
  })

  it('finds the station through a different spelling', async () => {
    const sources = [sourceView({ id: 'backup' })]
    const load = vi.fn(async () => catalogue('backup', [{ id: 'b2', name: 'CCTV-1 高清', lineCount: 1 }]))
    const next = await pickLiveCandidate(
      { channel: { id: 'c9', name: 'CCTV1', lineCount: 1 }, sources, start: 0 },
      ['c9:0'],
      load,
    )
    expect(next).toMatchObject({ sourceId: 'backup', channelId: 'b2' })
  })

  it('leaves a switched-off source alone, and never re-asks the one it already owns', async () => {
    const sources = [sourceView({ id: 'main', active: true }), sourceView({ id: 'off', enabled: false })]
    const load = vi.fn(async () => catalogue('off', [{ id: 'b1', name: '湖南卫视', lineCount: 1 }]))
    expect(await pickLiveCandidate(context(sources), ['c1:0', 'c1:1'], load)).toBeNull()
    expect(load).not.toHaveBeenCalled()
  })

  it('answers null when every line everywhere has been tried', async () => {
    const sources = [sourceView({ id: 'backup' })]
    const load = vi.fn(async () => catalogue('backup', [{ id: 'b1', name: '湖南卫视', lineCount: 1 }]))
    const next = await pickLiveCandidate(context(sources), ['c1:0', 'c1:1', 'backup:b1:0'], load)
    expect(next).toBeNull()
  })

  it('copes with a source whose list cannot be fetched', async () => {
    const sources = [sourceView({ id: 'broken' })]
    const load = vi.fn(async () => null)
    expect(await pickLiveCandidate(context(sources), ['c1:0', 'c1:1'], load)).toBeNull()
  })
})
