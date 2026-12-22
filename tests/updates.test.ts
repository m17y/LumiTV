import { afterEach, expect, it, vi } from 'vitest'
import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { extra } from '../src/copy.extra'
import * as network from '../src/main/playback/network'
import { checkUpdate, cleanupUpdateCache, downloadUpdate, installerArgs, launchUpdateInstaller, matchDesktopAssetVersion } from '../src/main/updates'

const reply = (value: unknown) => ({ text: JSON.stringify(value), url: new URL('https://api.github.com') })
const asset = (name: string, state = 'uploaded', size = 100) => ({ name, state, size })
const release = (...assets: ReturnType<typeof asset>[]) => ({ draft: false, prerelease: false, assets })
const content = Buffer.from('Lumi release fixture')
const sha256 = createHash('sha256').update(content).digest('hex')
const name = 'LumiTV-1.2.0-Setup.exe'
const origin = `https://github.com/m17y/LumiTV/releases/download/v1.2.0/${name}`
const verified = { name, url: origin, size: content.length, sha256 }
const stream = (url: string, data: Buffer) => {
  const response = Object.assign(Readable.from([data]), { statusCode: 200, headers: { 'content-length': String(data.length) } })
  return { url: new URL(url), response: response as unknown as IncomingMessage }
}
afterEach(() => { vi.restoreAllMocks() })

it('looks across pages for the highest uploaded stable Windows installer', async () => {
  const irrelevant = release(asset('LumiTV-TV-50.0.0.apk'), asset('LumiTV-7.0.0-Setup.exe', 'open'), asset('LumiTV-6.0.0-Setup.exe', 'uploaded', 0))
  const first = [...Array(27).fill(irrelevant), { ...release(asset('LumiTV-9.0.0-Setup.exe')), draft: true },
    { ...release(asset('LumiTV-8.0.0-Setup.exe')), prerelease: true }, release(asset('LumiTV-1.2.9-Setup.exe'))]
  const read = vi.spyOn(network, 'getText').mockResolvedValueOnce(reply(first)).mockResolvedValueOnce(reply([release(asset('LumiTV-1.10.0-Setup.exe'))]))
  await expect(checkUpdate('1.4.0', '', 'win32')).resolves.toEqual({ status: 'available', version: '1.10.0', canOpenReleases: true })
  expect(String(read.mock.calls[1]?.[0])).toMatch(/page=2$/)
})

it('distinguishes a current version, no Windows releases and a failed response', async () => {
  vi.spyOn(network, 'getText').mockResolvedValueOnce(reply([release(asset('LumiTV-1.1.4-Setup.exe'))]))
    .mockResolvedValueOnce(reply([])).mockResolvedValueOnce(reply({ message: 'unavailable' }))
    .mockRejectedValue(new Error('manifest unavailable'))
  await expect(checkUpdate('1.1.4', '', 'win32')).resolves.toMatchObject({ status: 'current', version: '1.1.4' })
  await expect(checkUpdate('1.1.4', '', 'win32')).resolves.toEqual({ status: 'unpublished' })
  await expect(checkUpdate('1.1.4', '', 'win32')).rejects.toThrow(extra.updateFailed)
})

it('falls back to latest.json when the GitHub releases API is rate limited', async () => {
  const sha = 'c'.repeat(64)
  const manifest = {
    tag_name: 'v1.2.11', draft: false, prerelease: false,
    html_url: 'https://github.com/m17y/LumiTV/releases/tag/v1.2.11',
    assets: [{
      name: 'LumiTV-1.2.11-Setup.exe', state: 'uploaded', size: 4096,
      digest: `sha256:${sha}`,
      browser_download_url: 'https://github.com/m17y/LumiTV/releases/download/v1.2.11/LumiTV-1.2.11-Setup.exe',
    }],
  }
  const read = vi.spyOn(network, 'getText')
    .mockResolvedValueOnce({ text: JSON.stringify({ message: 'API rate limit exceeded' }), url: new URL('https://api.github.com') })
    .mockRejectedValueOnce(new Error('mirror unavailable'))
    .mockResolvedValueOnce({ text: JSON.stringify(manifest), url: new URL('https://github.com/m17y/LumiTV/releases/latest/download/latest.json') })
  await expect(checkUpdate('1.2.10', '', 'win32')).resolves.toEqual({
    status: 'available', version: '1.2.11', canOpenReleases: true, canDownload: true,
    asset: { name: 'LumiTV-1.2.11-Setup.exe', url: manifest.assets[0].browser_download_url, size: 4096, sha256: sha },
  })
  expect(String(read.mock.calls[1]?.[0])).toBe('https://gh-proxy.com/https://github.com/m17y/LumiTV/releases/latest/download/latest.json')
  expect(String(read.mock.calls[2]?.[0])).toBe('https://github.com/m17y/LumiTV/releases/latest/download/latest.json')
})

it('keeps custom HTTPS version manifests independent from GitHub releases', async () => {
  const read = vi.spyOn(network, 'getText').mockResolvedValue(reply({ version: '2.0.0' }))
  await expect(checkUpdate('1.1.4', 'https://updates.example.org/version')).resolves.toEqual({ status: 'available', version: '2.0.0' })
  await expect(checkUpdate('1.1.4', 'http://updates.example.org/version')).rejects.toThrow(extra.updateFailed)
  expect(read).toHaveBeenCalledTimes(1)
})

it('only offers accelerated download for an asset whose URL and digest come from GitHub', async () => {
  const clean = { ...asset(name, 'uploaded', verified.size), browser_download_url: origin, digest: `sha256:${sha256}` }
  const record = { ...release(), tag_name: 'v1.2.0' }
  vi.spyOn(network, 'getText')
    .mockResolvedValueOnce(reply([{ ...record, assets: [clean] }]))
    .mockResolvedValueOnce(reply([{ ...record, assets: [{ ...clean, browser_download_url: 'https://example.org/file.exe' }] }]))
    .mockResolvedValueOnce({ ...reply([{ ...record, assets: [clean] }]), url: new URL('https://mirror.example.org') })
    .mockRejectedValue(new Error('manifest unavailable'))
  await expect(checkUpdate('1.1.5', '', 'win32')).resolves.toMatchObject({ status: 'available', canDownload: true, asset: verified })
  await expect(checkUpdate('1.1.5', '', 'win32')).resolves.toEqual({ status: 'available', version: '1.2.0', canOpenReleases: true })
  await expect(checkUpdate('1.1.5', '', 'win32')).rejects.toThrow(extra.updateFailed)
})

it('falls back from the mirror to the official file after a bad hash', async () => {
  const mirror = `https://gh-proxy.com/${origin}`
  const open = vi.spyOn(network, 'openPublic')
    .mockResolvedValueOnce(stream(mirror, Buffer.alloc(content.length)))
    .mockResolvedValueOnce(stream(origin, content))
  const directory = mkdtempSync(join(tmpdir(), 'lumi-update-'))
  try {
    const destination = join(directory, name)
    await downloadUpdate(verified, destination)
    expect(open.mock.calls.map(([url]) => url)).toEqual([mirror, origin])
    expect(readFileSync(destination)).toEqual(content)
    expect(readdirSync(directory)).toEqual([name])
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

it('retains the existing installer when no source returns verified bytes', async () => {
  vi.spyOn(network, 'openPublic').mockImplementation(async url => stream(String(url), Buffer.alloc(content.length)))
  const directory = mkdtempSync(join(tmpdir(), 'lumi-update-'))
  try {
    const destination = join(directory, name)
    writeFileSync(destination, 'previous installer')
    await expect(downloadUpdate(verified, destination)).rejects.toThrow(extra.updateDownloadFailed)
    expect(readFileSync(destination, 'utf8')).toBe('previous installer')
    expect(readdirSync(directory)).toEqual([name])
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

it('reuses a previously verified installer and cleans stale update cache files', async () => {
  const open = vi.spyOn(network, 'openPublic')
  const directory = mkdtempSync(join(tmpdir(), 'lumi-update-'))
  try {
    const destination = join(directory, name)
    writeFileSync(destination, content)
    writeFileSync(join(directory, 'LumiTV-1.1.5-Setup.exe'), 'old installer')
    writeFileSync(join(directory, '.lumi-update-stale.part'), 'partial')
    writeFileSync(join(directory, 'keep.txt'), 'unrelated')
    const progress: Array<{ transferred: number; total: number }> = []
    await downloadUpdate(verified, destination, value => progress.push(value))
    expect(open).not.toHaveBeenCalled()
    expect(progress).toEqual([{ transferred: content.length, total: content.length }])
    await cleanupUpdateCache(directory, name)
    expect(readdirSync(directory).sort()).toEqual([name, 'keep.txt'])
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

it('launches a verified installer with interactive upgrade flags and rejects tampered files', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumi-update-'))
  try {
    const destination = join(directory, name)
    writeFileSync(destination, content)
    const launched: Array<{ filePath: string; args: string[] }> = []
    const unref = vi.fn()
    await launchUpdateInstaller(destination, verified, 'C:\\Users\\demo\\AppData\\Local\\Programs\\Lumi', (filePath, args) => {
      launched.push({ filePath, args })
      const child = Object.assign(new EventEmitter(), { pid: 4321, unref }) as unknown as ChildProcess
      return child
    }, 'win32')
    expect(installerArgs('C:\\Apps\\Lumi')).toEqual(['--updated', '--currentuser', '/D=C:\\Apps\\Lumi'])
    expect(launched).toEqual([{ filePath: destination, args: ['--updated', '--currentuser', '/D=C:\\Users\\demo\\AppData\\Local\\Programs\\Lumi'] }])
    expect(unref).toHaveBeenCalledTimes(1)

    const macLaunched: Array<{ filePath: string; args: string[] }> = []
    await launchUpdateInstaller(destination, verified, undefined, (filePath, args) => {
      macLaunched.push({ filePath, args })
      return Object.assign(new EventEmitter(), { pid: 4322, unref }) as unknown as ChildProcess
    }, 'darwin')
    expect(macLaunched).toEqual([{ filePath: 'open', args: [destination] }])

    writeFileSync(destination, 'tampered')
    await expect(launchUpdateInstaller(destination, verified, undefined, undefined, 'win32')).rejects.toThrow(extra.updateInstallFailed)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

it('selects platform-specific macOS and Linux release assets', async () => {
  expect(matchDesktopAssetVersion('LumiTV-1.3.0-mac-arm64.dmg', 'darwin', 'arm64')).toEqual({ version: '1.3.0', priority: 2 })
  expect(matchDesktopAssetVersion('LumiTV-1.3.0-mac-x64.dmg', 'darwin', 'arm64')).toBeUndefined()
  expect(matchDesktopAssetVersion('LumiTV-1.3.0-mac-universal.dmg', 'darwin', 'arm64')).toEqual({ version: '1.3.0', priority: 1 })
  expect(matchDesktopAssetVersion('LumiTV-1.3.0-linux-x86_64.AppImage', 'linux', 'x64')).toEqual({ version: '1.3.0', priority: 2 })
  expect(matchDesktopAssetVersion('LumiTV-1.3.0-linux-amd64.deb', 'linux', 'x64')).toEqual({ version: '1.3.0', priority: 1 })

  const macName = 'LumiTV-1.3.0-mac-arm64.dmg'
  const macUrl = `https://github.com/m17y/LumiTV/releases/download/v1.3.0/${macName}`
  const linuxName = 'LumiTV-1.3.0-linux-x86_64.AppImage'
  const linuxUrl = `https://github.com/m17y/LumiTV/releases/download/v1.3.0/${linuxName}`
  const releaseEntry = {
    draft: false,
    prerelease: false,
    tag_name: 'v1.3.0',
    assets: [
      { ...asset(macName, 'uploaded', content.length), browser_download_url: macUrl, digest: `sha256:${sha256}` },
      { ...asset(linuxName, 'uploaded', content.length), browser_download_url: linuxUrl, digest: `sha256:${sha256}` },
    ],
  }
  vi.spyOn(network, 'getText').mockResolvedValue(reply([releaseEntry]))
  await expect(checkUpdate('1.2.0', '', 'darwin', 'arm64')).resolves.toMatchObject({ status: 'available', version: '1.3.0', canDownload: true, asset: { name: macName } })
  await expect(checkUpdate('1.2.0', '', 'linux', 'x64', false)).resolves.toMatchObject({ status: 'available', version: '1.3.0', canDownload: true, asset: { name: linuxName } })

  const debName = 'LumiTV-1.3.0-linux-amd64.deb'
  const debUrl = `https://github.com/m17y/LumiTV/releases/download/v1.3.0/${debName}`
  const linuxBoth = {
    ...releaseEntry,
    assets: [
      ...releaseEntry.assets,
      { ...asset(debName, 'uploaded', content.length), browser_download_url: debUrl, digest: `sha256:${sha256}` },
    ],
  }
  vi.spyOn(network, 'getText').mockResolvedValue(reply([linuxBoth]))
  await expect(checkUpdate('1.2.0', '', 'linux', 'x64', true)).resolves.toMatchObject({ status: 'available', version: '1.3.0', canDownload: true, asset: { name: debName } })
  await expect(checkUpdate('1.2.0', '', 'linux', 'x64', false)).resolves.toMatchObject({ status: 'available', version: '1.3.0', canDownload: true, asset: { name: linuxName } })
})

it('replaces a writable Linux AppImage in place and launches .deb packages directly with xdg-open', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumi-linux-update-'))
  try {
    const appImageName = 'LumiTV-1.3.0-linux-x86_64.AppImage'
    const appImageAsset = {
      name: appImageName,
      url: `https://github.com/m17y/LumiTV/releases/download/v1.3.0/${appImageName}`,
      size: content.length,
      sha256,
    }
    const downloaded = join(directory, appImageName)
    const installedAppImage = join(directory, 'Lumi.AppImage')
    writeFileSync(downloaded, content)
    writeFileSync(installedAppImage, 'old appimage')
    const launched: Array<{ filePath: string; args: string[] }> = []
    const unref = vi.fn()
    await launchUpdateInstaller(downloaded, appImageAsset, undefined, (filePath, args) => {
      launched.push({ filePath, args })
      return Object.assign(new EventEmitter(), { pid: 5001, unref }) as unknown as ChildProcess
    }, 'linux', installedAppImage)
    expect(launched).toEqual([{ filePath: installedAppImage, args: [] }])
    expect(readFileSync(installedAppImage)).toEqual(content)

    const debName = 'LumiTV-1.3.0-linux-amd64.deb'
    const debAsset = {
      name: debName,
      url: `https://github.com/m17y/LumiTV/releases/download/v1.3.0/${debName}`,
      size: content.length,
      sha256,
    }
    const debPath = join(directory, debName)
    writeFileSync(debPath, content)
    const debLaunched: Array<{ filePath: string; args: string[] }> = []
    await launchUpdateInstaller(debPath, debAsset, undefined, (filePath, args) => {
      debLaunched.push({ filePath, args })
      return Object.assign(new EventEmitter(), { pid: 5002, unref }) as unknown as ChildProcess
    }, 'linux')
    expect(debLaunched).toEqual([{ filePath: 'xdg-open', args: [debPath] }])
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
