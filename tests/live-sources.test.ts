import { describe, expect, it, vi } from 'vitest'
import {
  applyLiveManifest, EMPTY_LIVE_STATE, LiveCatalogueCache, liveStreamOf, loadLiveChannels, parseLiveState,
  seedLiveSources, serializeLiveState, type LiveSourceRecord, type LiveSourceState,
} from '../src/shared/live-sources'
import { parseLivePlaylist } from '../src/shared/live'

const PLAYLIST = [
  '#EXTM3U',
  '#EXTINF:-1 group-title="央视",CCTV-1',
  'http://one.test/a.m3u8',
  'http://one.test/a-backup.m3u8',
  '#EXTINF:-1 group-title="央视",CCTV-2',
  'http://one.test/b.m3u8',
].join('\n')

const MANIFEST = JSON.stringify({
  version: 3,
  verifiedAt: '2026-12-11',
  sources: [{ key: 'cctv', name: '央卫视', enabled: true, urls: ['http://mirror.test/a.m3u', 'http://mirror.test/b.m3u'] }],
})

const source = (over: Partial<LiveSourceRecord> = {}): LiveSourceRecord => ({
  id: 's1', name: '央卫视', url: 'http://mirror.test/a.m3u', channelCount: 0, groupCount: 0, enabled: true, ...over,
})

describe('the stored list of live sources', () => {
  it('reads back what it wrote', () => {
    const state: LiveSourceState = {
      version: 1,
      sources: [source({ rawText: PLAYLIST, channelCount: 2, groupCount: 1, builtin: 'cctv' }), source({ id: 's2', enabled: false })],
      activeId: 's1',
      seededVersion: 3,
      attempted: ['http://mirror.test/a.m3u'],
    }
    expect(parseLiveState(serializeLiveState(state))).toEqual(state)
  })

  it('survives a file that is not JSON at all', () => {
    expect(parseLiveState('}not json{')).toEqual(EMPTY_LIVE_STATE)
  })

  it('points at a source that is still switched on', () => {
    const state = parseLiveState(JSON.stringify({
      sources: [source({ id: 's1', enabled: false }), source({ id: 's2' })],
      activeId: 's1',
    }))
    expect(state.activeId).toBe('s2')
  })

  it('keeps a source whose name is missing but its address is not', () => {
    const state = parseLiveState(JSON.stringify({ sources: [{ id: 's9', url: 'http://x.test/a.m3u' }] }))
    expect(state.sources[0]).toMatchObject({ id: 's9', name: 'http://x.test/a.m3u', enabled: true })
  })
})

describe('seeding the built-in sources', () => {
  it('adds the first mirror that answers', async () => {
    const fetchText = vi.fn(async (url: string) => {
      if (url === 'http://mirror.test/a.m3u') throw new Error('down')
      if (url === 'http://mirror.test/b.m3u') return PLAYLIST
      throw new Error('unexpected ' + url)
    })
    const result = await applyLiveManifest({ ...EMPTY_LIVE_STATE }, MANIFEST, fetchText, () => 'new-1')
    expect(result.changed).toBe(true)
    expect(result.state.sources).toHaveLength(1)
    expect(result.state.sources[0]).toMatchObject({ id: 'new-1', url: 'http://mirror.test/b.m3u', channelCount: 2, groupCount: 1, builtin: 'cctv' })
    expect(result.state.seededVersion).toBe(3)
    expect(result.state.attempted).toContain('http://mirror.test/a.m3u')
  })

  it('does not bring back a source the viewer deleted', async () => {
    // The tombstone is what makes a deletion stick: the URL was attempted, so it is skipped even
    // though the manifest still lists it.
    const state: LiveSourceState = { ...EMPTY_LIVE_STATE, seededVersion: 2, attempted: ['http://mirror.test/a.m3u', 'http://mirror.test/b.m3u'] }
    const fetchText = vi.fn(async () => PLAYLIST)
    const result = await applyLiveManifest(state, MANIFEST, fetchText, () => 'new-1')
    expect(result.changed).toBe(false)
    expect(result.state.sources).toHaveLength(0)
    expect(result.state.seededVersion).toBe(3)
  })

  it('does nothing at all for a manifest it has already applied', async () => {
    const fetchText = vi.fn(async () => PLAYLIST)
    const result = await applyLiveManifest({ ...EMPTY_LIVE_STATE, seededVersion: 3 }, MANIFEST, fetchText, () => 'new-1')
    expect(result.changed).toBe(false)
    expect(result.state.seededVersion).toBe(3)
  })

  it('never adds the same address twice', async () => {
    const state: LiveSourceState = { ...EMPTY_LIVE_STATE, sources: [source()] }
    const fetchText = vi.fn(async () => PLAYLIST)
    const result = await applyLiveManifest(state, MANIFEST, fetchText, () => 'new-1')
    expect(result.state.sources).toHaveLength(1)
  })

  it('gives up quietly when no manifest can be reached', async () => {
    const fetchText = vi.fn(async () => { throw new Error('offline') })
    const result = await seedLiveSources({ ...EMPTY_LIVE_STATE }, fetchText, () => 'new-1')
    expect(result).toEqual({ state: { ...EMPTY_LIVE_STATE }, changed: false })
  })
})

describe('turning a playlist into channels', () => {
  it('refuses text that holds no channel', async () => {
    await expect(loadLiveChannels(source(), async () => '<html>not a list</html>')).rejects.toThrow()
  })

  it('hands back the channels the playlist held', async () => {
    const { channels } = await loadLiveChannels(source(), async () => PLAYLIST)
    expect(channels.map(channel => channel.name)).toEqual(['CCTV-1', 'CCTV-2'])
    expect(channels[0]!.lines).toHaveLength(2)
  })

  it('plays the first line, or the one asked for', async () => {
    const { channels } = await loadLiveChannels(source(), async () => PLAYLIST)
    expect(liveStreamOf(channels[0]!).url).toBe('http://one.test/a.m3u8')
    expect(liveStreamOf(channels[0]!, 1).url).toBe('http://one.test/a-backup.m3u8')
  })

  it('falls back to the first line when the number is out of range', async () => {
    const { channels } = await loadLiveChannels(source(), async () => PLAYLIST)
    expect(liveStreamOf(channels[1]!, 7).index).toBe(0)
  })

  it('splits request headers off the address', () => {
    const channel = parseLivePlaylist(['#EXTM3U', '#EXTINF:-1,Test', 'http://h.test/x.m3u8|Referer=http://ref.test/'].join('\n'), 'http://h.test/l.m3u')
    expect(liveStreamOf(channel.channels[0]!).url).toBe('http://h.test/x.m3u8')
    expect(liveStreamOf(channel.channels[0]!).line.referer).toBe('http://ref.test/')
  })
})

describe('the channel cache', () => {
  it('loads a source once and remembers it', async () => {
    const load = vi.fn(async () => parseLivePlaylist(PLAYLIST, 'http://x.test/l.m3u').channels)
    const cache = new LiveCatalogueCache(load)
    await cache.channels(source())
    await cache.channels(source())
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('asks again when told to refresh', async () => {
    const load = vi.fn(async () => parseLivePlaylist(PLAYLIST, 'http://x.test/l.m3u').channels)
    const cache = new LiveCatalogueCache(load)
    await cache.channels(source())
    await cache.channels(source(), true)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('does not remember a failure', async () => {
    // A source that failed once must be retried on the next visit rather than staying broken.
    let attempts = 0
    const cache = new LiveCatalogueCache(async () => {
      attempts += 1
      if (attempts === 1) throw new Error('down')
      return parseLivePlaylist(PLAYLIST, 'http://x.test/l.m3u').channels
    })
    await expect(cache.channels(source())).rejects.toThrow('down')
    await expect(cache.channels(source())).resolves.toHaveLength(2)
  })
})
