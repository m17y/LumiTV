import { expect, it, vi } from 'vitest'
import { extra } from '../src/copy.extra'
import { RemoteSourceRules, parseSourceRules, SOURCE_RULES_URLS } from '../src/shared/source-rules'
import { desktopSourceRules } from '../src/main/playback/sources'
import * as network from '../src/main/playback/network'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const manifest = JSON.stringify({
  version: 1, verifiedAt: '2026-12-02', maxDropRatio: 0.15, foreignBlockMaxSeconds: 60,
  sources: [{
    key: 'fixture', name: 'Fixture', api: 'https://catalog.example.org/api', enabled: true,
    priority: 1, adPaths: [], fingerprints: [],
  }],
})

it('shares a CDN request and persists the validated list for the next launch', async () => {
  let cached: string | null = null
  const io = {
    download: vi.fn().mockResolvedValueOnce(manifest).mockRejectedValueOnce(new Error('CDN unavailable')),
    read: async () => cached,
    write: vi.fn(async (text: string) => { cached = text }),
  }
  const session = new RemoteSourceRules(io)
  const results = await Promise.all([session.load(), session.load()])
  expect(results).toEqual([parseSourceRules(manifest), parseSourceRules(manifest)])
  expect(io.download).toHaveBeenCalledTimes(1)
  expect(io.write).toHaveBeenCalledTimes(1)
  expect(await new RemoteSourceRules(io).load()).toEqual(results[0])
  expect(io.download).toHaveBeenCalledTimes(2)
  expect(io.write).toHaveBeenCalledTimes(1)
})

it('keeps a valid cached manifest when the download uses a blocked API port', async () => {
  const cached = manifest.replace('catalog.example.org', 'catalog.example.org:18443')
  const write = vi.fn(async () => {})
  const session = new RemoteSourceRules({
    download: async () => manifest.replace('catalog.example.org', 'catalog.example.org:25'),
    read: async () => cached,
    write,
  })
  expect(await session.load()).toEqual(parseSourceRules(cached))
  expect(write).not.toHaveBeenCalled()
})

it('rejects an invalid CDN response and retries after an unsuccessful first download', async () => {
  let now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  try {
    const io = {
      download: vi.fn().mockResolvedValueOnce(manifest.replace('catalog.example.org', '127.0.0.1')).mockResolvedValue(manifest),
      read: async () => 'invalid cached JSON',
      write: vi.fn(async () => {}),
    }
    const session = new RemoteSourceRules(io)
    await expect(session.load()).rejects.toThrow(extra.defaultSourcesUnavailable)
    await expect(session.load()).rejects.toThrow(extra.defaultSourcesUnavailable)
    expect(io.download).toHaveBeenCalledTimes(1)
    expect(io.write).not.toHaveBeenCalled()
    now += 6_000
    expect(await session.load()).toEqual(parseSourceRules(manifest))
    expect(io.write).toHaveBeenCalledTimes(1)
  } finally {
    clock.mockRestore()
  }
})

it('uses the bundled manifest on first launch and refreshes it in the same session', async () => {
  const updated = vi.fn()
  const fresh = manifest.replace('Fixture', 'Refreshed')
  const loader = new RemoteSourceRules({
    download: vi.fn().mockRejectedValueOnce(new Error('CDN unavailable')).mockResolvedValue(fresh),
    read: async () => null,
    bundled: async () => manifest,
    write: vi.fn(async () => {}),
    updated,
  })
  const clock = vi.spyOn(Date, 'now')
  try {
    await expect(loader.load()).resolves.toEqual(parseSourceRules(manifest))
    expect(loader.usingFallback).toBe(true)
    clock.mockReturnValue(Date.now() + 6_000)
    const update = loader.load(true)
    await expect(update).resolves.toEqual(parseSourceRules(fresh))
    await expect(loader.load()).resolves.toEqual(parseSourceRules(fresh))
    expect(loader.usingFallback).toBe(false)
    expect(updated).toHaveBeenCalledOnce()
  } finally { clock.mockRestore() }
})

it('prefers the newer version between cached and bundled manifests when CDN is unreachable', async () => {
  const v7 = manifest.replace('"version":1', '"version":7').replace('Fixture', 'CachedV7')
  const v8 = manifest.replace('"version":1', '"version":8').replace('Fixture', 'BundledV8')
  const v9 = manifest.replace('"version":1', '"version":9').replace('Fixture', 'CachedV9')

  const upgraded = new RemoteSourceRules({
    download: async () => { throw new Error('CDN unavailable') },
    read: async () => v7,
    bundled: async () => v8,
    write: vi.fn(async () => {}),
  })
  await expect(upgraded.load()).resolves.toEqual(parseSourceRules(v8))

  const newerCache = new RemoteSourceRules({
    download: async () => { throw new Error('CDN unavailable') },
    read: async () => v9,
    bundled: async () => v8,
    write: vi.fn(async () => {}),
  })
  await expect(newerCache.load()).resolves.toEqual(parseSourceRules(v9))
})

it('keeps the highest local version on cold start and on subsequent CDN refreshes', async () => {
  const version = (n: number) => JSON.stringify({ ...JSON.parse(manifest), version: n })
  const write = vi.fn(async (_text: string) => {})
  const download = vi.fn().mockResolvedValueOnce(version(7)).mockResolvedValueOnce(version(6)).mockResolvedValue(version(10))
  const read = vi.fn().mockResolvedValueOnce(version(9)).mockResolvedValue(null)
  const loader = new RemoteSourceRules({ download, read, bundled: async () => version(8), write })
  expect((await loader.load()).version).toBe(9)
  expect((await loader.load(true)).version).toBe(9)
  expect(write).not.toHaveBeenCalled()
  expect((await loader.load(true)).version).toBe(10)
  expect(JSON.parse(write.mock.lastCall![0]).version).toBe(10)
  const afterUpgrade = new RemoteSourceRules({ download: async () => version(7), read: async () => null, bundled: async () => version(8), write })
  expect((await afterUpgrade.load()).version).toBe(8)
  expect(write).toHaveBeenCalledTimes(1)
})

it('preserves desktop environment and user-directory overrides across upgrades', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lumi-rules-'))
  const bundled = join(dir, 'shipped.json'), explicit = join(dir, 'explicit.json')
  const remote = vi.spyOn(network, 'getText').mockResolvedValue({ text: manifest, url: new URL('https://example.org') })
  try {
    vi.stubEnv('LUMI_SOURCE_CONFIG', '')
    await writeFile(bundled, manifest.replace('"version":1', '"version":2'))
    const legacy = manifest.replace('"version":1', '"version":2').replace('Fixture', 'Legacy')
    await writeFile(join(dir, 'play-sources.json'), legacy)
    expect(await desktopSourceRules(dir, bundled, vi.fn()).load()).toEqual(parseSourceRules(legacy))
    await writeFile(explicit, manifest.replace('Fixture', 'Explicit'))
    vi.stubEnv('LUMI_SOURCE_CONFIG', explicit)
    expect((await desktopSourceRules(dir, bundled, vi.fn()).load()).sources[0].name).toBe('Explicit')
    expect(remote).not.toHaveBeenCalled()
    vi.stubEnv('LUMI_SOURCE_CONFIG', '')
    await writeFile(join(dir, 'play-sources.json'), manifest)
    expect((await desktopSourceRules(dir, bundled, vi.fn()).load()).version).toBe(2)
    // 镜像是一次性全问的：慢的那个失败不代表快的那个也失败，所以每一轮都要问全部。
    expect(remote).toHaveBeenCalledTimes(SOURCE_RULES_URLS.length)
  } finally {
    remote.mockRestore()
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
})
