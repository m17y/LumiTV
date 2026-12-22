import { contextBridge, ipcRenderer } from 'electron'
import type { DesktopPlatform, LumiBridge } from '../shared/api'
import { unwrap } from '../shared/rpc'

const desktopPlatform: DesktopPlatform = process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : 'win32'

async function call<T>(method: string, ...args: unknown[]): Promise<T> { return unwrap(await ipcRenderer.invoke('lumi:invoke', method, args)) }
function subscribe<T>(channel: string, callback: (value: T) => void): () => void {
  const listener = (_: Electron.IpcRendererEvent, value: T) => callback(value)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}
const bridge: LumiBridge = {
  routes: {
    get: () => call('routes.get'),
    config: id => call('routes.config', id),
    builtInSources: () => call('routes.builtInSources'),
    add: (name, input) => call('routes.add', name, input),
    edit: (id, name, input) => call('routes.edit', id, name, input),
    setEnabled: (id, enabled) => call('routes.setEnabled', id, enabled),
    selectChild: (id, childUrl) => call('routes.selectChild', id, childUrl),
    remove: id => call('routes.remove', id),
  },
  data: {
    home: () => call('data.home'), filters: type => call('data.filters', type),
    channel: (type, query, cursor) => call('data.channel', type, query, cursor),
    detail: id => call('data.detail', id), related: id => call('data.related', id),
    subject: id => call('data.subject', id), libraryPage: (ids, cursor, request, cachedOnly) => call('data.libraryPage', ids, cursor, request, cachedOnly),
    cancelLibrary: request => call('data.cancelLibrary', request),
    person: id => call('data.person', id), personWorks: (id, cursor) => call('data.personWorks', id, cursor),
    byIds: ids => call('data.byIds', ids), search: q => call('data.search', q),
    suggest: q => call('data.suggest', q), hotSearches: () => call('data.hotSearches'),
    titleHints: q => call('data.titleHints', q),
    playback: (id, episode, quality, key) => call('data.playback', id, episode, quality, key),
    retryPlayback: (id, episode, quality, failure) => call('data.retryPlayback', id, episode, quality, failure),
    availability: (id, preferredEpisode, key) => call('data.availability', id, preferredEpisode, key),
    sources: (id, episode, key) => call('data.sources', id, episode, key),
    sourceSearch: query => call('data.sourceSearch', query),
    playbackRules: () => call('playback.rules'),
    prepareSwitch: (id, episode, options) => call('playback.prepareSwitch', id, episode, options),
    acceptSwitch: (id, episode, selectionId, key) => call('playback.acceptSwitch', id, episode, selectionId, key),
    playbackFrom: (id, episode, source, quality) => call('data.playbackFrom', id, episode, source, quality),
    align: input => call('playback.align', input),
    onHome: callback => subscribe('lumi:home', callback),
    onCatalogueUpdate: callback => subscribe('lumi:catalogue', callback)
  },
  sources: {
    health: workId => call('sources.health', workId),
    observe: (sourceKey, playSeconds, stallSeconds) => call('sources.observe', sourceKey, playSeconds, stallSeconds),
  },
  danmu: {
    fetch: input => call('danmu.fetch', input),
    cancel: requestKey => call('danmu.cancel', requestKey),
  },
  netmeter: {
    probe: (url, options) => call('netmeter.probe', url, options),
  },
  hongguo: {
    list: (kind, page) => call('hongguo.list', kind, page),
    detail: seriesId => call('hongguo.detail', seriesId),
    open: seriesId => call('hongguo.open', seriesId),
    episodes: seriesId => call('hongguo.episodes', seriesId),
    play: (seriesId, episode) => call('hongguo.play', seriesId, episode),
  },
  live: {
    sources: () => call('live.sources'),
    refresh: () => call('live.refresh'),
    add: (name, url) => call('live.add', name, url),
    remove: id => call('live.remove', id),
    setEnabled: (id, enabled) => call('live.setEnabled', id, enabled),
    select: id => call('live.select', id),
    catalogue: (sourceId, refresh) => call('live.catalogue', sourceId, refresh),
    stream: (channelId, line, sourceId) => call('live.stream', channelId, line, sourceId),
  },
  user: {
    get: () => call('user.get'), dispatch: action => call('user.dispatch', action), subscribe: callback => subscribe('lumi:user', callback),
    recovery: () => call('user.recovery'), recover: restoreBackup => call('user.recover', restoreBackup), exportRecovery: () => call('user.exportRecovery')
  },
  window: { minimize: () => call('window.minimize'), maximize: () => call('window.maximize'), close: () => call('window.close'), fullscreen: value => call('window.fullscreen', value), getState: () => call('window.state'), subscribe: callback => subscribe('lumi:window', callback) },
  app: {
    platform: desktopPlatform,
    info: () => call('app.info'), checkUpdate: () => call('app.checkUpdate'), downloadUpdate: () => call('app.downloadUpdate'),
    installUpdate: () => call('app.installUpdate'), onUpdateProgress: callback => subscribe('lumi:update-progress', callback),
    openReleases: () => call('app.openReleases'),
    subscribe: callback => subscribe('lumi:notice', callback),
    onBeforeClose: callback => { beforeClose.add(callback); return () => { beforeClose.delete(callback) } }
  }
}
const beforeClose = new Set<() => void | Promise<void>>()
ipcRenderer.on('lumi:closing', async (_event, nonce: string) => {
  await Promise.allSettled([...beforeClose].map(callback => Promise.resolve().then(callback)))
  ipcRenderer.send('lumi:close-ready', nonce)
})
contextBridge.exposeInMainWorld('lumi', bridge)
