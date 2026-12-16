import { describe, expect, it, vi } from 'vitest'
import {
  applyLiveManifest, activeSourceOf, EMPTY_LIVE_STATE, LiveCatalogueCache, liveCatalogueOf, liveSourceViews,
  liveStreamOf, loadLiveChannels, newerLiveManifest, parseLiveState, seedLiveSources, serializeLiveState, withSourceAdded,
  withSourceEnabled, withSourceLoaded, withSourceRemoved, withSourceSelected,
  type LiveSourceRecord, type LiveSourceState,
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

describe('the list the viewer works with', () => {
  const two = (): LiveSourceState => ({
    version: 1,
    sources: [source({ id: 's1' }), source({ id: 's2', name: '备用' })],
    activeId: 's1',
    seededVersion: 1,
    attempted: [],
  })

  it('marks exactly one source active', () => {
    expect(liveSourceViews(two()).filter(view => view.active).map(view => view.id)).toEqual(['s1'])
  })

  it('adds a source without moving the active one', () => {
    const next = withSourceAdded(two(), source({ id: 's3' }))
    expect(next.sources).toHaveLength(3)
    expect(next.activeId).toBe('s1')
  })

  it('makes the first source active when the list was empty', () => {
    const next = withSourceAdded({ ...EMPTY_LIVE_STATE }, source({ id: 's1' }))
    expect(next.activeId).toBe('s1')
  })

  it('hands the active flag to a survivor when the active source goes', () => {
    const next = withSourceRemoved(two(), 's1')
    expect(next.sources.map(entry => entry.id)).toEqual(['s2'])
    expect(next.activeId).toBe('s2')
  })

  it('switches to the other source when the active one is stopped', () => {
    const next = withSourceEnabled(two(), 's1', false)
    expect(next.activeId).toBe('s2')
    expect(liveSourceViews(next).find(view => view.active)?.id).toBe('s2')
  })

  it('switches a stopped source back on when it is chosen', () => {
    const stopped = withSourceEnabled(two(), 's2', false)
    const next = withSourceSelected(stopped, 's2')
    expect(next.activeId).toBe('s2')
    expect(next.sources.find(entry => entry.id === 's2')?.enabled).toBe(true)
  })

  it('records channel counts once, and leaves the state untouched otherwise', () => {
    const channels = parseLivePlaylist(PLAYLIST, 'http://x.test/l.m3u').channels
    const loaded = withSourceLoaded(two(), 's1', channels, PLAYLIST)
    expect(loaded.sources[0]).toMatchObject({ channelCount: 2, groupCount: 1, rawText: PLAYLIST })
    expect(withSourceLoaded(loaded, 's1', channels, PLAYLIST)).toBe(loaded)
  })

  it('ignores a load for a source that is no longer there', () => {
    const state = two()
    expect(withSourceLoaded(state, 'gone', [], '')).toBe(state)
  })

  it('counts each group and points logos at the loader of the client asking', () => {
    const channels = parseLivePlaylist(PLAYLIST + String.fromCharCode(10) + '#EXTINF:-1 group-title="卫视",湖南卫视' + String.fromCharCode(10) + 'http://one.test/h.m3u8', 'http://x.test/l.m3u').channels
    const catalogue = liveCatalogueOf(source({ id: 's1' }), channels, url => 'relay:' + url)
    expect(catalogue.groups).toEqual([{ name: '央视', count: 2 }, { name: '卫视', count: 1 }])
    expect(catalogue.channels.every(channel => channel.logo.startsWith('relay:') || channel.logo === '')).toBe(true)
  })
})


describe('dropping a built-in source that left the manifest', () => {
  const OLD = JSON.stringify({
    version: 4,
    sources: [{ key: 'kept', name: '还在', enabled: true, urls: ['http://mirror.test/kept.m3u'] }],
  })

  it('removes a seeded source whose key is gone, and leaves the rest alone', async () => {
    const state: LiveSourceState = {
      version: 1,
      sources: [
        source({ id: 'builtin-kept', url: 'http://mirror.test/kept.m3u', builtin: 'kept' }),
        source({ id: 'builtin-dropped', url: 'http://mirror.test/old.m3u', builtin: 'ipv4-backup' }),
        source({ id: 'mine', url: 'http://mine.test/a.m3u' }),
      ],
      activeId: 'builtin-dropped',
      seededVersion: 3,
      attempted: [],
    }
    const fetchText = vi.fn(async () => PLAYLIST)
    const result = await applyLiveManifest(state, OLD, fetchText, () => 'new-1')
    expect(result.state.sources.map(entry => entry.id)).toEqual(['builtin-kept', 'mine'])
    expect(result.changed).toBe(true)
    // 被删的那条正好是当前源，得挑一个还能用的顶上，不能留个空指针。
    expect(result.state.activeId).toBe('builtin-kept')
  })

  it('keeps a source the user added even when it shares a built-in key', async () => {
    const state: LiveSourceState = {
      version: 1,
      sources: [source({ id: 'mine', url: 'http://mine.test/a.m3u' })],
      seededVersion: 4,
      attempted: [],
    }
    const result = await applyLiveManifest(state, OLD, vi.fn(async () => PLAYLIST), () => 'new-1')
    expect(result.state.sources.map(entry => entry.id)).toEqual(['mine'])
    expect(result.changed).toBe(false)
  })
})


describe('the manifest that ships inside the app', () => {
  const BUNDLED = JSON.stringify({
    version: 7,
    sources: [{ key: 'packed', name: '包里的源', enabled: true, urls: ['http://packed.test/a.m3u'] }],
  })

  it('seeds from the packaged list when GitHub cannot be reached', async () => {
    const fetchText = vi.fn(async (url: string) => {
      if (url === 'http://packed.test/a.m3u') return PLAYLIST
      throw new Error('offline')
    })
    const bundled = vi.fn(async () => BUNDLED)
    const result = await seedLiveSources({ ...EMPTY_LIVE_STATE }, fetchText, () => 'new-1', bundled)
    expect(bundled).toHaveBeenCalled()
    expect(result.state.sources.map(entry => entry.builtin)).toEqual(['packed'])
    expect(result.state.seededVersion).toBe(7)
  })

  it('keeps the remote list when it is the newer one', async () => {
    // 清单地址返回远端清单，播放列表地址返回频道表；其余（镜像）当它挂了。
    const fetchText = vi.fn(async (url: string) => {
      if (url === 'http://mirror.test/a.m3u') return PLAYLIST
      if (url.endsWith('live-sources.json')) return MANIFEST
      throw new Error('offline')
    })
    // 包里那份比远端还旧：CDN 缓存还没刷，这时候不该拿旧的顶掉新的。
    const bundled = vi.fn(async () => JSON.stringify({
      version: 1,
      sources: [{ key: 'stale', name: '旧源', enabled: true, urls: ['http://stale.test/a.m3u'] }],
    }))
    const result = await seedLiveSources({ ...EMPTY_LIVE_STATE }, fetchText, () => 'new-1', bundled)
    expect(bundled).toHaveBeenCalled()
    expect(result.state.sources.map(entry => entry.builtin)).toEqual(['cctv'])
  })

  it('prefers the packaged list when the CDN is still serving an older one', async () => {
    const fetchText = vi.fn(async (url: string) => {
      if (url === 'http://mirror.test/a.m3u') return PLAYLIST
      if (url === 'http://packed.test/a.m3u') return PLAYLIST
      if (url.endsWith('live-sources.json')) return MANIFEST
      throw new Error('offline')
    })
    const bundled = vi.fn(async () => BUNDLED)
    const result = await seedLiveSources({ ...EMPTY_LIVE_STATE }, fetchText, () => 'new-1', bundled)
    expect(result.state.sources.map(entry => entry.builtin)).toEqual(['packed'])
  })

  it('stays quiet when the packaged list is missing too', async () => {
    const fetchText = vi.fn(async () => Promise.reject(new Error('offline')))
    const bundled = vi.fn(async () => Promise.reject(new Error('ENOENT')))
    const result = await seedLiveSources({ ...EMPTY_LIVE_STATE }, fetchText, () => 'new-1', bundled)
    expect(result.changed).toBe(false)
    expect(result.state.sources).toEqual([])
  })
})

describe('choosing between the remote manifest and the packaged one', () => {
  const manifest = (version: number) => JSON.stringify({ version, sources: [{ key: 'k' + version, name: '源' + version, urls: ['https://e.example/a.m3u'] }] })

  it('takes whichever is newer, because a CDN can serve a stale @main for hours', async () => {
    expect(newerLiveManifest(manifest(4), manifest(5))).toBe(manifest(5))
    expect(newerLiveManifest(manifest(6), manifest(5))).toBe(manifest(6))
    expect(newerLiveManifest(manifest(5), manifest(5))).toBe(manifest(5))
    expect(newerLiveManifest(null, manifest(5))).toBe(manifest(5))
    expect(newerLiveManifest(manifest(4), null)).toBe(manifest(4))
    expect(newerLiveManifest(null, null)).toBeNull()
    // 坏掉的一份不算数
    expect(newerLiveManifest('not json', manifest(5))).toBe(manifest(5))
  })
})


describe('the recommended source', () => {
  it('replaces whatever the list had picked, but only when the manifest brings it in', async () => {
    const playlist = ['#EXTM3U', '#EXTINF:-1,一台', 'https://one.test/a.m3u8'].join(String.fromCharCode(10))
    const fetchText = vi.fn(async () => playlist)
    const manifest = JSON.stringify({
      version: 9,
      sources: [
        { key: 'old', name: '老源', url: 'https://old.test/a.m3u' },
        { key: 'new', name: '新源', url: 'https://new.test/a.m3u', default: true },
      ],
    })
    const before: LiveSourceState = {
      ...EMPTY_LIVE_STATE,
      sources: [{ id: 'old-id', name: '老源', url: 'https://old.test/a.m3u', channelCount: 1, groupCount: 1, enabled: true, builtin: 'old' }],
      activeId: 'old-id',
      seededVersion: 8,
    }
    const seeded = await applyLiveManifest(before, manifest, fetchText, () => 'new-id')
    expect(seeded.state.activeId).toBe('new-id')

    // 再跑一次同样的清单：没有新东西进来，用户自己选的那条不该被抢走。
    const again = await applyLiveManifest({ ...seeded.state, activeId: 'old-id' }, manifest, fetchText, () => 'other')
    expect(again.changed).toBe(false)
    expect(again.state.activeId).toBe('old-id')
  })
})

