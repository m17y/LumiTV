import type { AppNotice, LumiBridge, UpdateDownloadProgress, WindowState } from '../shared/api'
import { mobileCast } from './casting'
import { mobileCustomRoutes } from './custom-routes'
import { MobileDoubanService } from './douban'
import { loadNativeConfig, nativeAction } from './native-bridge'
import { MobileHongguoService } from './hongguo'
import { MobileLiveService } from './live'
import { probeMobile } from './netmeter'
import { MobilePlaybackService } from './playback'
import { isShortId, mobileShortChannel } from './short'
import { createMobileUpdater } from './updates'
import { mobileUserStore } from './user-store'
import { SOURCE_ITEM_PREFIX } from '../shared/source-search'

const isSourceItemId = (id: string) => id.startsWith(SOURCE_ITEM_PREFIX)

export async function installMobileBridge(): Promise<LumiBridge> {
  const cfg = await loadNativeConfig()
  const user = mobileUserStore()
  const douban = new MobileDoubanService()
  const routes = mobileCustomRoutes()
  const playback = new MobilePlaybackService(douban, routes)
  const mobileLive = new MobileLiveService()
  const mobileHongguo = new MobileHongguoService({
    quality: async () => (await user.get()).settings.quality,
    enabled: async () => (await user.get()).settings.hongguoExperimental === true,
  })
  let danmu: Promise<InstanceType<typeof import('../main/danmu/service').DanmuService>> | undefined
  const danmuStarts = new Map<string, symbol>()
  const updater = createMobileUpdater()
  // 收藏和历史里可能混着豆瓣条目和片源条目，两种都要能按原顺序取回。
  // 短剧频道的条目也是片源来的，但分类由频道自己取，和「片源条目」不是一套。
  const short = mobileShortChannel(() => playback.channelSources())
  const subjectOf = (id: string) => isShortId(id) ? short.detail(id) : douban.subject(id)
  playback.setSubjectResolver(subjectOf)

  const byIds = async (ids: string[]) => {
    if (!ids.some(id => isSourceItemId(id) || isShortId(id))) return douban.byIds(ids)
    const local = new Map<string, import('../contract/types').MediaItem>()
    await Promise.allSettled(ids.filter(isSourceItemId).map(async id => { local.set(id, await playback.sourceItem(id)) }))
    await Promise.allSettled(ids.filter(isShortId).map(async id => { local.set(id, await short.detail(id)) }))
    const rest = ids.filter(id => !local.has(id))
    const base = rest.length ? await douban.byIds(rest) : []
    const found = new Map(base.map(item => [item.id, item] as const))
    return ids.flatMap(id => {
      const item = local.get(id) ?? found.get(id)
      return item ? [item] : []
    })
  }

  /**
   * 收藏和历史里可能躺着短剧条目——豆瓣不认识它们，豆瓣那边只会回一条失败。
   * 这里把失败的那几条就地换成短剧自己的条目，分页的偏移一点没动。
   */
  const libraryPage = async (ids: string[], cursor?: string, request?: string, cachedOnly?: boolean) => {
    const shorts = ids.filter(isShortId)
    // 豆瓣看到 sd- 开头的 id 会直接报错，所以它们根本不进豆瓣那一边；
    // 剩下的顺序不变，游标照样对得上。
    const page = await douban.libraryPage(ids.filter(id => !isShortId(id)), cursor, request, cachedOnly)
    if (cursor || !shorts.length) return page
    const items: import('../contract/types').MediaItem[] = []
    const failures = [...page.failures]
    for (let at = 0; at < shorts.length; at += 6) {
      await Promise.all(shorts.slice(at, at + 6).map(async id => {
        try {
          items.push(await short.detail(id))
        } catch (error) {
          failures.push({ id, code: String((error as { code?: string }).code ?? 'NOT_FOUND') })
        }
      }))
    }
    return { ...page, items: [...page.items, ...items], failures }
  }

  const windowListeners = new Set<(state: WindowState) => void>()
  const noticeListeners = new Set<(notice: AppNotice) => void>()
  const progressListeners = new Set<(progress: UpdateDownloadProgress) => void>()
  const beforeCloseListeners = new Set<() => void | Promise<void>>()

  let windowState: WindowState = { maximized: false, fullscreen: false }
  let fullscreenRequest = Promise.resolve()
  let appliedFullscreen = false
  let appliedOrientation: 'portrait' | 'landscape' | null = null
  let fullscreenOrientation: 'portrait' | 'landscape' | null = null
  let fullscreenGeneration = 0

  const emitWindowState = () => {
    for (const listener of windowListeners) listener({ ...windowState })
  }

  const flushBeforeClose = () => {
    for (const listener of beforeCloseListeners) {
      try { void listener() } catch { /* ignore */ }
    }
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushBeforeClose()
    })
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', flushBeforeClose)
  }

  const bridge: LumiBridge = {
    cast: mobileCast(cfg),
    live: mobileLive,
    hongguo: mobileHongguo,
    routes: {
      get: () => routes.get(),
      config: id => routes.config(id),
      builtInSources: () => playback.builtInSources(),
      add: (name, input) => routes.add(name, input),
      edit: (id, name, input) => routes.edit(id, name, input),
      setEnabled: (id, enabled) => routes.setEnabled(id, enabled),
      selectChild: (id, childUrl) => routes.selectChild(id, childUrl),
      remove: id => routes.remove(id),
      ...(cfg.platform === 'android' ? {
        plugins: (id: string) => routes.plugins(id),
        approvePlugin: (id: string, review: Parameters<typeof routes.approvePlugin>[1]) => routes.approvePlugin(id, review),
      } : {}),
    },
    data: {
      home: () => douban.home(),
      // 短剧不由豆瓣供片：分类和列表都来自片源自己那两个分类（见 mobile/short.ts）。
      filters: type => type === 'short' ? short.filters() : douban.filters(type),
      channel: (type, query, cursor) => type === 'short' ? short.channel(query, cursor) : douban.channel(type, query, cursor),
      detail: id => isSourceItemId(id) ? playback.sourceItem(id) : isShortId(id) ? short.detail(id) : douban.detail(id),
      subject: id => isSourceItemId(id) ? playback.sourceItem(id) : subjectOf(id),
      related: id => isSourceItemId(id) || isShortId(id) ? Promise.resolve([]) : douban.related(id),
      byIds: ids => byIds(ids),
      libraryPage: (ids, cursor, request, cachedOnly) => libraryPage(ids, cursor, request, cachedOnly),
      cancelLibrary: async request => { douban.cancelLibrary(request) },
      search: q => douban.search(q),
      searchResults: q => douban.searchResults(q),
      suggest: q => douban.suggest(q),
      titleHints: q => douban.titleHints(q),
      hotSearches: () => douban.hotSearches(),
      person: id => douban.person(id),
      personWorks: (id, cursor) => douban.personWorks(id, cursor),
      availability: (id, episode, key) => playback.availability(id, episode, key),
      playback: (id, episode, quality, episodeKey) => playback.playback(id, episode, quality, episodeKey),
      retryPlayback: (id, episode, quality) => playback.retryPlayback(id, episode, quality),
      sources: (id, episode, episodeKey) => playback.sources(id, episode, episodeKey),
      sourceSearch: query => playback.searchByKeyword(query),
      playbackRules: () => playback.playbackRules(),
      prepareSwitch: (id, episode, options) => playback.prepareSwitch(id, episode, options),
      acceptSwitch: (id, episode, selectionId, episodeKey) => playback.acceptSwitch(id, episode, selectionId, episodeKey),
      align: input => playback.align(input),
      playbackFrom: (id, episode, source, quality) => playback.playbackFrom(id, episode, source, quality),
      onHome: listener => douban.onHome(listener),
      onCatalogueUpdate: listener => playback.onCatalogueUpdate(listener),
    },
    sources: {
      health: () => playback.health(),
      observe: (sourceKey, playSeconds, stallSeconds) => playback.observe(sourceKey, playSeconds, stallSeconds),
    },
    danmu: {
      fetch: async input => {
        const requestKey = input.requestKey ?? 'player'
        const start = Symbol()
        danmuStarts.set(requestKey, start)
        danmu ??= import('../main/danmu/service').then(({ DanmuService }) => new DanmuService()).catch(error => {
          danmu = undefined
          throw error
        })
        const checkCurrent = () => {
          if (danmuStarts.get(requestKey) !== start) throw new DOMException('Danmu request cancelled', 'AbortError')
        }
        try {
          const service = await danmu
          checkCurrent()
          service.cancel(requestKey)
          const subject = await douban.subject(input.id)
          checkCurrent()
          const meta = douban.getMetadata(input.id)
          return service.fetch({
            workId: input.id,
            title: subject.title,
            originalTitle: subject.originalTitle,
            aliases: meta?.aliases,
            year: subject.year,
            type: subject.type,
            episode: input.episode,
            episodeTitle: input.episodeTitle,
            keyword: input.keyword,
            platform: input.platform,
            candidateId: input.candidateId,
            requestKey,
          })
        } finally {
          if (danmuStarts.get(requestKey) === start) danmuStarts.delete(requestKey)
        }
      },
      cancel: async (requestKey = 'player') => {
        danmuStarts.delete(requestKey)
        const service = await danmu?.catch(() => undefined)
        service?.cancel(requestKey)
      },
    },
    netmeter: {
      probe: (url, options) => probeMobile(url, options),
    },
    user,
    window: {
      minimize: async () => {},
      maximize: async () => {},
      close: async () => {},
      fullscreen: (value, orientation) => {
        const requestedOrientation = value ? orientation ?? null : null
        if (windowState.fullscreen === value && fullscreenOrientation === requestedOrientation) return fullscreenRequest
        const generation = ++fullscreenGeneration
        windowState = { ...windowState, fullscreen: value }
        fullscreenOrientation = requestedOrientation
        fullscreenRequest = fullscreenRequest.catch(() => {}).then(async () => {
          await nativeAction('fullscreen', requestedOrientation ? { enabled: value, orientation: requestedOrientation } : { enabled: value })
          appliedFullscreen = value
          appliedOrientation = requestedOrientation
        }).catch(error => {
          if (generation === fullscreenGeneration) {
            windowState = { ...windowState, fullscreen: appliedFullscreen }
            fullscreenOrientation = appliedOrientation
            emitWindowState()
          }
          throw error
        })
        emitWindowState()
        return fullscreenRequest
      },
      getState: async () => ({ ...windowState }),
      subscribe: listener => {
        windowListeners.add(listener)
        return () => { windowListeners.delete(listener) }
      },
    },
    app: {
      platform: cfg.platform,
      info: async () => ({ version: cfg.version, platform: cfg.platform, arch: cfg.arch }),
      checkUpdate: () => updater.checkUpdate(),
      downloadUpdate: () => updater.downloadUpdate(progress => {
        for (const listener of progressListeners) listener(progress)
      }),
      installUpdate: () => updater.installUpdate(notice => {
        for (const listener of noticeListeners) listener(notice)
      }),
      onUpdateProgress: listener => {
        progressListeners.add(listener)
        return () => { progressListeners.delete(listener) }
      },
      openReleases: () => updater.openReleases(),
      ...(cfg.platform === 'android' ? { copyDiagnostics: () => nativeAction('copy-logs', {}) } : {}),
      subscribe: listener => {
        noticeListeners.add(listener)
        return () => { noticeListeners.delete(listener) }
      },
      onBeforeClose: listener => {
        beforeCloseListeners.add(listener)
        return () => { beforeCloseListeners.delete(listener) }
      },
    },
  }

  window.lumi = bridge
  return bridge
}
