import { Component, lazy, Suspense, useEffect, useId, useLayoutEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { MediaItem, MediaType } from '../contract/types'
import { SCROLLED_PX } from '../contract/constants'
import { fmt, t } from '../contract/copy'
import logo from './brand/logo-mark.svg?url'
import type { WindowState } from '../shared/api'
import { extra } from '../copy.extra'
import { dataAttr, EmptyState, ErrorState, Icon, IconButton, Spinner, Tip, TooltipProvider } from './components'
import { errorText, UiProvider, useNotify, useRemote, UserProvider, useUser, useWindowControlsContainer } from './state'
import { back, go, handleBack, onRouteLeave, registerBackHandler, useRoute } from './router'
import { pageMemory, pageMemoryKey } from './page-memory'
import { channelEntries, ChannelPage, DetailPage, HomePage, LibraryPage, mediaTypes, PersonPage, MobileWatchPage, RecoveryPage, SearchPage, SettingsPage } from './pages'
import { HongguoDetailPage, HongguoPage } from './HongguoPage'
import { isMobilePlatform, useDeviceLayout, type FormFactor } from './device'
const Player = lazy(() => import('./Player'))
const LivePage = lazy(() => import('./LivePage').then(module => ({ default: module.LivePage })))

function WindowControls({ state }: { state: WindowState }) {
  const notify = useNotify()
  const container = useWindowControlsContainer()
  const run = (operation: () => Promise<void>) => void operation().catch(error => notify(errorText(error)))
  const controls = <div className="winctl">
    <button className="winctl__btn" aria-label={t.window.minimize} onClick={() => run(window.lumi.window.minimize)}><Icon name="win-min" size="sm" /></button>
    <button className="winctl__btn" aria-label={state.maximized ? t.window.restore : t.window.maximize} onClick={() => run(window.lumi.window.maximize)}><Icon name={state.maximized ? 'win-restore' : 'win-max'} size="sm" /></button>
    <button className="winctl__btn winctl__btn--close" aria-label={t.window.close} onClick={() => run(window.lumi.window.close)}><Icon name="win-close" size="sm" /></button>
  </div>
  return container ? createPortal(controls, container) : controls
}

/** 启动后多久做那次静默检查。放着首屏先加载完，别跟片源请求抢带宽。 */
const UPDATE_NOTICE_DELAY_MS = 6000
/** 用户点过「不再提示」的版本记在这里，同一版本不再打扰。 */
const UPDATE_NOTICE_SKIP_KEY = 'lumi:update-notice-skip'
/**
 * 上次查到的结果。GitHub 的 releases 接口匿名调用每小时只有 60 次，一次检查还要翻页，
 * 每次启动都查会把额度耗光（耗光后连手动检查都失败），所以六小时内只查一次。
 * 缓存里带上查询当时的版本号：应用升级后缓存自动作废，免得拿旧结论误报。
 */
const UPDATE_NOTICE_CACHE_KEY = 'lumi:update-notice-cache'
const UPDATE_NOTICE_INTERVAL_MS = 6 * 60 * 60 * 1000

type NoticeCache = { at: number; appVersion: string; latest?: string }

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    // 隐私模式等场景拿不到存储，退化成每次都查，不该为此报错。
    return null
  }
}

function writeStorage(key: string, value: string) {
  try { window.localStorage.setItem(key, value) } catch { /* 同上，存不下就算了 */ }
}

function readSkipVersion(): string | undefined {
  return readStorage(UPDATE_NOTICE_SKIP_KEY) ?? undefined
}

function writeSkipVersion(version: string) {
  writeStorage(UPDATE_NOTICE_SKIP_KEY, version)
}

function readCache(): NoticeCache | undefined {
  const raw = readStorage(UPDATE_NOTICE_CACHE_KEY)
  if (!raw) return undefined
  try {
    const value = JSON.parse(raw) as Partial<NoticeCache>
    if (typeof value?.at !== 'number' || typeof value.appVersion !== 'string') return undefined
    return { at: value.at, appVersion: value.appVersion, latest: typeof value.latest === 'string' ? value.latest : undefined }
  } catch {
    return undefined
  }
}

/**
 * 六小时内查过就复用结论，否则重新查一次并记下来。
 * 查失败（断网、被限流）不写缓存，下次启动会再试。
 */
async function latestVersion(now: number): Promise<{ latest?: string; appVersion: string }> {
  const appVersion = (await window.lumi.app.info()).version
  const cached = readCache()
  if (cached && cached.appVersion === appVersion && now - cached.at < UPDATE_NOTICE_INTERVAL_MS) {
    return { latest: cached.latest, appVersion }
  }
  const result = await window.lumi.app.checkUpdate()
  const latest = result.status === 'available' ? result.version : undefined
  writeStorage(UPDATE_NOTICE_CACHE_KEY, JSON.stringify({ at: now, appVersion, latest }))
  return { latest, appVersion }
}

/**
 * 启动后迟一点做一次版本检查，有新版本就摆在角上，用户可以自己决定要不要升。
 *
 * 只在这一处做静默检查：以前只有「设置 → 关于 → 检查更新」这一条手动路径，
 * 装了就不管的人永远停在安装时的版本。这里刻意不自动下载、不打断当前播放，
 * 失败也完全静默——检查更新不该是一个会弹错误框的操作。
 */
function UpdateNotice() {
  const [version, setVersion] = useState<string>()
  const [dismissed, setDismissed] = useState(false)
  useEffect(() => {
    let alive = true
    const timer = setTimeout(() => {
      void (async () => {
        try {
          if (!window.lumi?.app?.checkUpdate) return
          const { latest } = await latestVersion(Date.now())
          if (!alive || !latest) return
          if (readSkipVersion() === latest) return
          setVersion(latest)
        } catch {
          // 断网、被墙、限流、接口改了都不提示，用户主动点检查时才会看到失败原因。
        }
      })()
    }, UPDATE_NOTICE_DELAY_MS)
    return () => { alive = false; clearTimeout(timer) }
  }, [])
  if (!version || dismissed) return null
  const skip = () => { writeSkipVersion(version); setDismissed(true) }
  return <div className="updatenotice" role="status">
    <span className="updatenotice__text">{fmt(extra.updateNotice, { v: version })}</span>
    <button className="btn btn--sm" onClick={() => { setDismissed(true); go('/settings') }}>{extra.updateNoticeView}</button>
    <button className="updatenotice__close" aria-label={fmt(extra.updateNoticeSkip, { v: version })} onClick={skip}><Icon name="close" size="sm" /></button>
  </div>
}

function Highlight({ title, query }: { title: string; query: string }) {
  const index = title.toLowerCase().indexOf(query.toLowerCase())
  return index < 0 ? title : <>{title.slice(0, index)}<mark>{title.slice(index, index + query.length)}</mark>{title.slice(index + query.length)}</>
}

function SearchBox({ currentQuery, routeKey, onOpenChange, phoneRootTab }: { currentQuery: string; routeKey: string; onOpenChange?(open: boolean): void; phoneRootTab?: boolean }) {
  const [value, setValue] = useState(currentQuery)
  const [open, setOpen] = useState(false)
  const [debounced, setDebounced] = useState('')
  const [active, setActive] = useState(-1)
  const [online, setOnline] = useState(navigator.onLine)
  const input = useRef<HTMLInputElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const { state, dispatch } = useUser()
  const notify = useNotify()
  const query = value.trim()
  const close = () => { setActive(-1); setOpen(false) }
  const dismiss = () => { close(); input.current?.blur() }
  useLayoutEffect(() => {
    onOpenChange?.(open)
    return () => onOpenChange?.(false)
  }, [open, onOpenChange])
  useEffect(() => { const timer = setTimeout(() => setDebounced(query), query ? 220 : 0); return () => clearTimeout(timer) }, [query])
  const results = useRemote(async (): Promise<{ suggestions?: MediaItem[]; titles?: string[]; hot?: string[] }> => {
    if (!open) return {}
    if (/^[a-z0-9\s]+$/i.test(debounced)) return { titles: await window.lumi.data.titleHints(debounced) }
    return debounced ? { suggestions: await window.lumi.data.suggest(debounced) } : { hot: await window.lumi.data.hotSearches() }
  }, [open, debounced, online], false, JSON.stringify([open, debounced, online]))
  useEffect(() => { setValue(currentQuery); close(); input.current?.blur() }, [routeKey])
  useEffect(() => {
    if (!open) return
    return registerBackHandler(() => {
      dismiss()
      return true
    })
  }, [open])
  useEffect(() => {
    const pointer = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) close() }
    const keyboard = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector('[role="dialog"],[role="menu"]')) return
      const typing = (event.target as HTMLElement)?.matches('input,textarea,[contenteditable=true]')
      if ((event.key.toLowerCase() === 'k' && (event.ctrlKey || event.metaKey)) || (event.key === '/' && !typing)) {
        event.preventDefault(); setOpen(true); input.current?.focus(); input.current?.select()
      }
    }
    const network = () => { setActive(-1); setOnline(navigator.onLine) }
    document.addEventListener('pointerdown', pointer)
    document.addEventListener('keydown', keyboard)
    addEventListener('online', network); addEventListener('offline', network)
    return () => { document.removeEventListener('pointerdown', pointer); document.removeEventListener('keydown', keyboard); removeEventListener('online', network); removeEventListener('offline', network) }
  }, [])
  const waiting = results.loading || debounced !== query
  const suggestions = results.data?.suggestions ?? []
  const titles = results.data?.titles ?? []
  const hot = results.data?.hot ?? []
  const empty = Boolean(query) && !waiting && !results.error && suggestions.length === 0 && titles.length === 0
  const hasPanel = !query || waiting || Boolean(results.error) || suggestions.length > 0 || titles.length > 0 || empty
  const targets = waiting || results.error ? [] : query ? titles.length > 0 ? titles.map(title => `/search?q=${encodeURIComponent(title)}`) : suggestions.map(item => `/detail/${item.id}`) : hot.map(word => `/search?q=${encodeURIComponent(word)}`)
  const choose = (index: number) => {
    if (query && suggestions[index]) void dispatch({ type: 'search:add', query: suggestions[index].title }).catch(error => notify(errorText(error)))
    if (query && titles[index]) void dispatch({ type: 'search:add', query: titles[index] }).catch(error => notify(errorText(error)))
    if (targets[index]) go(targets[index])
  }
  return <div className="search" role="search" ref={root} data-open={dataAttr(open)} onBlur={event => { if (!root.current?.contains(event.relatedTarget as Node)) close() }}>
    {phoneRootTab !== undefined && (phoneRootTab && !open
      ? <a className="topbar__logo" href="#/" aria-label={t.nav.home}><img src={logo} alt="" /></a>
      : <IconButton name="arrow-left" label={t.action.back} className="topbar__back" onClick={open ? dismiss : () => back()} />)}
    <label className="field" data-filled={dataAttr(value)}><Icon name="search" size="sm" className="field__icon" />
      <input className="field__input" type={phoneRootTab === undefined ? 'search' : 'text'} enterKeyHint="search" ref={input} value={value} placeholder={extra.searchInitialsPlaceholder} aria-label={t.search.label} autoComplete="off" spellCheck={false}
        role="combobox" aria-autocomplete="list" aria-haspopup="listbox" aria-expanded={open && hasPanel} aria-controls="search-suggestions" aria-activedescendant={open && active >= 0 && active < targets.length ? `search-item-${active}` : undefined}
        onChange={event => { setActive(-1); setValue(event.target.value); setOpen(true) }} onFocus={() => setOpen(true)} onClick={() => setOpen(true)} onKeyDown={event => {
          if (event.nativeEvent.isComposing) return
          const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
          if (step) {
            if (!open) { event.preventDefault(); setOpen(true); return }
            if (!targets.length) return
            event.preventDefault()
            const next = active < 0 ? step > 0 ? 0 : targets.length - 1 : (active + step + targets.length) % targets.length
            setActive(next)
            panel.current?.querySelectorAll<HTMLElement>('.suggest__item,.hotlist__item')[next]?.scrollIntoView({ block: 'nearest' })
          } else if (event.key === 'Enter') { event.preventDefault(); if (open && targets[active]) choose(active); else if (query) go(`/search?q=${encodeURIComponent(query)}`) }
          else if (event.key === 'Escape' && open) { event.preventDefault(); close() }
        }} />
      {!isMobilePlatform(window.lumi?.app.platform) && <kbd className="kbd field__hint">{window.lumi?.app.platform === 'darwin' ? '⌘ K' : 'Ctrl K'}</kbd>}<button className="field__clear" type="button" aria-label={t.action.clearInput} tabIndex={-1} onClick={() => { setActive(-1); setValue(''); input.current?.focus(); setOpen(true) }}><Icon name="close" size="sm" /></button>
    </label>
    <div id="search-suggestions" className="search__panel" ref={panel} role={query && !waiting && !results.error && (titles.length > 0 || suggestions.length > 0) ? 'listbox' : undefined} aria-label={query ? t.search.label : undefined} inert={!open || !hasPanel} data-open={dataAttr(open && hasPanel)} onMouseDown={event => event.preventDefault()} onPointerMove={event => { if (event.movementX || event.movementY) setActive(-1) }}>
      {query ? waiting ? <Spinner /> : results.error ? <ErrorState error={results.error} retry={results.reload} /> : titles.length > 0 ? titles.map((title, index) => <a className="suggest__item" role="option" aria-selected={active === index} id={`search-item-${index}`} key={title} href={`#/search?q=${encodeURIComponent(title)}`} data-highlighted={dataAttr(active === index)} onClick={() => { void dispatch({ type: 'search:add', query: title }).catch(error => notify(errorText(error))) }}><Icon name="search" size="sm" /><span className="suggest__text">{title}</span></a>) : suggestions.length > 0 ? suggestions.map((item, index) => <a className="suggest__item" role="option" aria-selected={active === index} id={`search-item-${index}`} key={item.id} href={`#/detail/${item.id}`} data-highlighted={dataAttr(active === index)} onClick={() => { void dispatch({ type: 'search:add', query: item.title }).catch(error => notify(errorText(error))) }}><Icon name="search" size="sm" /><span className="suggest__text"><Highlight title={item.title} query={query} /></span><span className="suggest__type">{t.nav[item.type]}</span></a>) : open ? <EmptyState icon="search-x" text={t.search.empty} /> : null : <>
        {state.searches.length > 0 && <div className="search__group"><div className="search__head"><span className="search__label">{t.search.recent}</span><button className="text-btn" onClick={() => { void dispatch({ type: 'search:clear' }).catch(error => notify(errorText(error))) }}>{t.action.clear}</button></div><div className="search__chips">{state.searches.map(word => <a className="chip chip--solid" key={word} href={`#/search?q=${encodeURIComponent(word)}`}>{word}</a>)}</div></div>}
        <div className="search__group"><div className="search__head"><span className="search__label">{t.search.hot}</span></div>{waiting ? <Spinner /> : results.error ? <ErrorState error={results.error} retry={results.reload} /> : <div className="hotlist" role="listbox" aria-label={extra.hotSearchSource}>{hot.map((word, index) => <a className="hotlist__item" role="option" aria-selected={index === active} id={`search-item-${index}`} href={`#/search?q=${encodeURIComponent(word)}`} key={word} data-highlighted={dataAttr(index === active)}><span className="hotlist__rank">{index + 1}</span><span className="hotlist__title">{word}</span></a>)}</div>}</div>
      </>}
    </div>
  </div>
}

function Topbar({ path, query, routeKey, scrolled, hidden, formFactor, onSearchOpenChange }: { path: string; query: string; routeKey: string; scrolled: boolean; hidden: boolean; formFactor: FormFactor; onSearchOpenChange(open: boolean): void }) {
  const isPhone = formFactor === 'phone'
  const showPhoneTabs = isPhone && (path === '/' || path.startsWith('/channel/') || path.startsWith('/hongguo'))
  const isRootTab = path === '/' || path.startsWith('/channel/') || (formFactor !== 'desktop' && (path.startsWith('/hongguo') || path === '/me' || path === '/me/favorites' || path === '/me/history' || path === '/settings'))
  const nav = useRef<HTMLElement>(null)
  const indicator = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const sync = () => {
      const current = nav.current?.querySelector<HTMLElement>('[aria-current=page]')
      if (current && indicator.current) { indicator.current.style.setProperty('--x', `${current.offsetLeft}px`); indicator.current.style.setProperty('--w', `${current.offsetWidth}px`) }
    }
    const observer = new ResizeObserver(sync)
    if (nav.current) observer.observe(nav.current)
    sync(); void document.fonts.ready.then(sync)
    return () => observer.disconnect()
  }, [path, formFactor])
  if (isPhone) {
    const phoneChannels = [{ path: '/', label: extra.navRecommend }, ...channelEntries]
    return <header className="topbar" inert={hidden} data-scrolled={dataAttr(scrolled)} data-has-tabs={dataAttr(showPhoneTabs)} data-topbar-hidden={dataAttr(hidden)}>
      <div className="topbar__row">
        <SearchBox currentQuery={query} routeKey={routeKey} onOpenChange={onSearchOpenChange} phoneRootTab={isRootTab} />
      </div>
      {showPhoneTabs && <nav className="topbar__tabs" aria-label={extra.channelSwitcher}>
        {phoneChannels.map(entry => <a className="topbar__tab" key={entry.path} href={`#${entry.path}`} aria-current={entry.path === path ? 'page' : undefined}>{entry.label}</a>)}
      </nav>}
    </header>
  }
  if (formFactor === 'tablet') {
    const hasCategories = path === '/' || path.startsWith('/channel/') || path.startsWith('/hongguo')
    const heading = path === '/' ? extra.navRecommend : path.startsWith('/channel/') ? extra.navChannels : path.startsWith('/hongguo') ? extra.navHongguo : path.startsWith('/live') ? extra.liveTitle : path.startsWith('/me') ? t.nav.me : path === '/settings' ? t.nav.settings : t.search.label
    return <header className="topbar tablet-topbar" inert={hidden} data-scrolled={dataAttr(scrolled)} data-topbar-hidden={dataAttr(hidden)}>
      <div className="tablet-topbar__row">
        {!isRootTab && <IconButton name="arrow-left" label={t.action.back} onClick={() => back()} />}
        <span className="tablet-topbar__title">{heading}</span>
        <SearchBox currentQuery={query} routeKey={routeKey} />
      </div>
      {hasCategories && <nav className="tablet-categories" aria-label={extra.channelSwitcher}>
        {[{ path: '/', label: extra.navRecommend }, ...channelEntries].map(entry => <a key={entry.path} href={`#${entry.path}`} aria-current={path === entry.path ? 'page' : undefined}>{entry.label}</a>)}
      </nav>}
    </header>
  }
  return <header className="topbar" inert={hidden} data-scrolled={dataAttr(scrolled)} data-topbar-hidden={dataAttr(hidden)}>
    {isRootTab ? <a className="topbar__logo" href="#/" aria-label={t.nav.home}><img src={logo} alt="" /></a> : <IconButton name="arrow-left" label={t.action.back} className="topbar__back" onClick={() => back()} />}
    <nav className="nav" ref={nav}>{[{ path: '/', label: t.nav.home }, ...channelEntries, { path: '/live', label: extra.liveTitle }].map(entry => <a className="nav__item" key={entry.path} href={`#${entry.path}`} aria-current={entry.path === path ? 'page' : undefined}>{entry.label}</a>)}<span className="nav__indicator" ref={indicator} /></nav>
    <div className="topbar__spacer" /><SearchBox currentQuery={query} routeKey={routeKey} />
    <div className="topbar__actions"><Tip label={t.nav.me}><a className="icon-btn" href="#/me" aria-label={t.nav.me} aria-current={path.startsWith('/me') ? 'page' : undefined}><Icon name="user" /></a></Tip><Tip label={t.nav.settings}><a className="icon-btn" href="#/settings" aria-label={t.nav.settings} aria-current={path === '/settings' ? 'page' : undefined}><Icon name="settings" /></a></Tip></div>
  </header>
}

function TabletRail({ path }: { path: string }) {
  const tabs = [
    { href: '#/', label: t.nav.home, icon: 'home' as const, active: path === '/' },
    { href: '#/channel/tv', label: extra.navChannels, icon: 'tv' as const, active: path.startsWith('/channel/') },
    { href: '#/live', label: extra.liveTitle, icon: 'cast' as const, active: path.startsWith('/live') },
    { href: '#/me', label: t.nav.me, icon: 'user' as const, active: path.startsWith('/me') },
    { href: '#/settings', label: t.nav.settings, icon: 'settings' as const, active: path === '/settings' },
  ]
  return <nav className="tablet-rail" aria-label={extra.bottomNav}>
    <a className="tablet-rail__brand" href="#/" aria-label={t.nav.home}><img src={logo} alt="" /></a>
    {tabs.map(tab => <a className="tablet-rail__item" key={tab.href} href={tab.href} aria-current={tab.active ? 'page' : undefined}><Icon name={tab.icon} /><span>{tab.label}</span></a>)}
  </nav>
}

function BottomNav({ path }: { path: string }) {
  const tabs: Array<{ href: string; label: string; icon: 'home' | 'tv' | 'user' | 'settings' | 'cast'; active: boolean }> = [
    { href: '#/', label: t.nav.home, icon: 'home', active: path === '/' },
    { href: '#/channel/tv', label: extra.navChannels, icon: 'tv', active: path.startsWith('/channel/') },
    { href: '#/live', label: extra.liveTitle, icon: 'cast', active: path.startsWith('/live') },
    { href: '#/me', label: t.nav.me, icon: 'user', active: path.startsWith('/me') },
    { href: '#/settings', label: t.nav.settings, icon: 'settings', active: path === '/settings' },
  ]
  return <nav className="bottom-nav" aria-label={extra.bottomNav}>
    {tabs.map(tab => <a className="bottom-nav__item" key={tab.href} href={tab.href} aria-current={tab.active ? 'page' : undefined}>
      <Icon name={tab.icon} />
      <span className="bottom-nav__label">{tab.label}</span>
    </a>)}
  </nav>
}

function PageScroll({ children, pageKey, onScroll }: { children: ReactNode; pageKey: string; onScroll: (top: number) => void }) {
  const viewport = useRef<HTMLDivElement>(null)
  const viewportId = useId()
  const content = useRef<HTMLDivElement>(null)
  const bar = useRef<HTMLDivElement>(null)
  const thumb = useRef<HTMLDivElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dragging = useRef<{ y: number; top: number; ratio: number } | null>(null)
  const [overflow, setOverflow] = useState(false)
  const [scrolling, setScrolling] = useState(false)
  useLayoutEffect(() => {
    const el = viewport.current
    const track = bar.current
    const handle = thumb.current
    if (!el || !track || !handle) return
    const memory = pageMemory.get(pageKey)
    const desired = memory?.top ?? 0
    const href = memory?.href
    let restored = desired === 0
    let focusRestored = !href
    const sync = () => {
      const delta = el.scrollHeight - el.clientHeight
      setOverflow(delta > 0)
      if (!restored && delta >= desired) { el.scrollTop = desired; restored = true }
      if (restored && !focusRestored && href) {
        const target = el.querySelector<HTMLElement>(`a[href="${CSS.escape(href)}"]`)
        if (target) { target.focus({ preventScroll: true }); focusRestored = true }
      }
      const height = Math.max(40, track.clientHeight * el.clientHeight / Math.max(1, el.scrollHeight))
      handle.style.setProperty('--scroll-area-thumb-height', `${height}px`)
      handle.style.translate = `0 ${delta > 0 ? (track.clientHeight - height) * el.scrollTop / delta : 0}px`
      track.setAttribute('aria-valuemax', String(Math.max(0, delta)))
      track.setAttribute('aria-valuenow', String(el.scrollTop))
      onScroll(el.scrollTop)
    }
    const observedScroll = () => { if (restored) pageMemory.saveScroll(pageKey, el.scrollTop); sync(); setScrolling(true); if (timer.current) clearTimeout(timer.current); timer.current = setTimeout(() => setScrolling(false), 500) }
    const touched = () => { restored = true; focusRestored = true }
    const leave = onRouteLeave(() => {
      const focused = el.contains(document.activeElement) ? document.activeElement?.closest('a[href]') : null
      if (restored) pageMemory.savePosition(pageKey, el.scrollTop, focused?.getAttribute('href') ?? undefined)
    })
    const observer = new ResizeObserver(sync)
    observer.observe(el)
    if (content.current) observer.observe(content.current)
    el.scrollTop = desired
    sync()
    el.addEventListener('scroll', observedScroll, { passive: true }); el.addEventListener('wheel', touched, { passive: true })
    el.addEventListener('pointerdown', touched, { passive: true }); el.addEventListener('keydown', touched)
    return () => { leave(); observer.disconnect(); el.removeEventListener('scroll', observedScroll); el.removeEventListener('wheel', touched); el.removeEventListener('pointerdown', touched); el.removeEventListener('keydown', touched); if (timer.current) clearTimeout(timer.current) }
  }, [pageKey])
  return <div className="scroll scroll--page"><div className="scroll__viewport" ref={viewport} id={viewportId} tabIndex={0} role="region" aria-label={extra.pageScroll}><div ref={content}>{children}</div></div>
    <div className="scroll__bar" ref={bar} hidden={!overflow} role="scrollbar" aria-orientation="vertical" aria-label={extra.pageScroll} aria-controls={viewportId} aria-valuemin={0} aria-valuemax={0} aria-valuenow={0} tabIndex={0} data-scrolling={dataAttr(scrolling)} onKeyDown={event => {
      const el = viewport.current
      if (!el) return
      const page = el.clientHeight * 0.9
      const step = event.key === 'ArrowDown' ? 40 : event.key === 'ArrowUp' ? -40 : event.key === 'PageDown' ? page : event.key === 'PageUp' ? -page : event.key === 'Home' ? -el.scrollTop : event.key === 'End' ? el.scrollHeight : undefined
      if (step === undefined) return
      event.preventDefault()
      el.scrollBy({ top: step, behavior: 'auto' })
    }} onPointerDown={event => {
      if (event.target !== event.currentTarget || !thumb.current || !viewport.current) return
      const direction = event.clientY < thumb.current.getBoundingClientRect().top ? -1 : 1
      viewport.current.scrollBy({ top: direction * viewport.current.clientHeight * 0.9,
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' })
    }}><div className="scroll__thumb" ref={thumb} onPointerDown={event => {
      const el = viewport.current
      if (!el || !bar.current || !thumb.current) return
      event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId)
      dragging.current = { y: event.clientY, top: el.scrollTop, ratio: (el.scrollHeight - el.clientHeight) / Math.max(1, bar.current.clientHeight - thumb.current.clientHeight) }
    }} onPointerMove={event => { if (dragging.current && viewport.current) viewport.current.scrollTop = dragging.current.top + (event.clientY - dragging.current.y) * dragging.current.ratio }} onPointerUp={() => { dragging.current = null }} onPointerCancel={() => { dragging.current = null }} /></div>
  </div>
}

function AppContent() {
  const route = useRoute()
  const scrollKey = pageMemoryKey(route.path, route.query)
  const user = useUser()
  const notify = useNotify()
  const [windowState, setWindowState] = useState<WindowState>({ maximized: false, fullscreen: false })
  const [scrolled, setScrolled] = useState(false)
  const [topbarHidden, setTopbarHidden] = useState(false)
  const lastScrollTop = useRef<number | null>(null)
  useEffect(() => {
    if (!window.lumi) return
    const unsubscribe = window.lumi.window.subscribe(setWindowState)
    const notices = window.lumi.app.subscribe(value => notify(value.message))
    const offline = () => notify(t.state.offline)
    addEventListener('offline', offline)
    void window.lumi.window.getState().then(setWindowState).catch(error => notify(errorText(error)))
    return () => { unsubscribe(); notices(); removeEventListener('offline', offline) }
  }, [])
  const platform = window.lumi?.app.platform ?? 'win32'
  const mobile = isMobilePlatform(platform)
  const formFactor = useDeviceLayout(platform)
  const isPhone = formFactor === 'phone'
  const playing = route.path.match(/^\/play\/([^/]+)(?:\/(\d+))?$/)
  const detailing = route.path.match(/^\/detail\/([^/]+)$/)
  const hongguoing = route.path.match(/^\/hongguo\/(\d{6,})$/)
  const mobileWatch = mobile && Boolean(playing || detailing || hongguoing)
  const [phoneSearchOpen, setPhoneSearchOpen] = useState(false)
  const phoneSearchActive = isPhone && (phoneSearchOpen || route.path === '/search')
  const showBottomNav = !playing && !mobileWatch && isPhone && !phoneSearchActive
  useEffect(() => {
    setTopbarHidden(false)
    lastScrollTop.current = null
  }, [route.key, formFactor])
  const handlePageScroll = (top: number) => {
    setScrolled(top > SCROLLED_PX)
    if (!mobile) {
      setTopbarHidden(false)
      lastScrollTop.current = top
      return
    }
    if (top <= 32) {
      setTopbarHidden(false)
      lastScrollTop.current = top
      return
    }
    const previous = lastScrollTop.current
    if (previous === null) {
      lastScrollTop.current = top
      return
    }
    const delta = top - previous
    if (Math.abs(delta) < 8) return
    setTopbarHidden(delta > 0)
    lastScrollTop.current = top
  }
  useEffect(() => {
    window.__lumiHandleBack = handleBack
    return () => {
      if (window.__lumiHandleBack === handleBack) delete window.__lumiHandleBack
    }
  }, [])
  useEffect(() => {
    const root = document.documentElement
    if (!mobile) {
      delete root.dataset.mobile
      delete root.dataset.formFactor
      delete root.dataset.bottomNav
      return
    }
    root.dataset.mobile = ''
    root.dataset.formFactor = formFactor
    if (showBottomNav) root.dataset.bottomNav = ''
    else delete root.dataset.bottomNav
    return () => {
      delete root.dataset.mobile
      delete root.dataset.formFactor
      delete root.dataset.bottomNav
    }
  }, [mobile, formFactor, showBottomNav])
  let page: ReactNode
  if (user.error) page = <RecoveryPage error={user.error} />
  else if (!user.ready) page = <main className="page"><Spinner /></main>
  else if (mobileWatch) {
    if (hongguoing) page = <HongguoDetailPage id={hongguoing[1]} key={route.path} />
    else {
      const watchId = playing ? playing[1] : detailing![1]
      const watchEpisode = playing ? (Number(playing[2]) || 0) : 0
      const watchKey = playing ? (route.query.get('issue') ?? undefined) : undefined
      page = <MobileWatchPage key={watchId} id={watchId} initialEpisode={watchEpisode} initialKey={watchKey} startFullscreen={Boolean(playing)} />
    }
  }
  else if (playing) page = <Suspense fallback={<main className="player" aria-busy="true" data-waiting="">
    <header className="player__top"><IconButton name="arrow-left" className="icon-btn--lg" label={t.action.back} onClick={() => back('/detail/' + playing[1])} /></header>
    <div className="player__center"><span className="spinner" role="status" aria-label={extra.loading} /></div>
  </main>}><Player key={route.key} id={playing[1]} episode={Number(playing[2]) || 0} requestedKey={route.query.get('issue') ?? undefined} /></Suspense>
  else if (route.path === '/') page = <HomePage />
  else if (route.path.startsWith('/channel/') && mediaTypes.includes(route.path.slice(9) as MediaType)) page = <ChannelPage key={route.path} type={route.path.slice(9) as MediaType} params={route.query} />
  else if (detailing) page = <DetailPage id={detailing[1]} key={route.path} />
  else if (/^\/person\/\d+$/.test(route.path)) page = <PersonPage id={route.path.slice(8)} key={route.path} />
  else if (route.path === '/search') page = <SearchPage query={route.query.get('q')?.trim() ?? ''} />
  else if (['/me', '/me/favorites', '/me/history'].includes(route.path)) page = <LibraryPage historyTab={route.path === '/me/history'} />
  else if (route.path === '/hongguo') page = <HongguoPage key={route.path + route.query.toString()} params={route.query} />
  else if (hongguoing) page = <HongguoDetailPage id={hongguoing[1]} key={route.path} />
  else if (route.path === '/live') page = <Suspense fallback={<main className="page" aria-busy="true"><Spinner /></main>}><LivePage key="live" /></Suspense>
  else if (route.path === '/settings') page = <SettingsPage />
  else page = <main className="page"><EmptyState text={extra.pageNotFound}><a className="btn" href="#/">{t.nav.home}</a></EmptyState></main>
  const showTabs = mobile && !mobileWatch && (route.path === '/' || route.path.startsWith('/channel/') || route.path.startsWith('/hongguo'))
  const hidePhoneTopbar = isPhone && !mobileWatch && ['/me', '/me/favorites', '/me/history', '/settings'].includes(route.path)
  const fullStage = (Boolean(playing) || mobileWatch) && user.ready && !user.error
  return <div className="app" data-platform={platform} data-mobile={dataAttr(mobile)} data-form-factor={formFactor} data-fullscreen={dataAttr(windowState.fullscreen)} data-search-active={dataAttr(phoneSearchActive)} data-topbar={hidePhoneTopbar ? 'none' : showTabs ? 'tabs' : undefined}>
    {formFactor === 'tablet' && !mobileWatch && <TabletRail path={route.path} />}
    {!playing && !mobileWatch && !hidePhoneTopbar && <Topbar path={route.path} query={route.path === '/search' ? route.query.get('q') ?? '' : ''} routeKey={route.key} scrolled={scrolled} hidden={mobile && topbarHidden} formFactor={formFactor} onSearchOpenChange={setPhoneSearchOpen} />}
    {fullStage ? page : <PageScroll pageKey={scrollKey} onScroll={handlePageScroll}>{page}</PageScroll>}
    {/* 全屏播放时不打扰，其他页面才摆这条提示 */}
    {!fullStage && <UpdateNotice />}
    {showBottomNav && <BottomNav path={route.path} />}
    {!mobile && platform !== 'darwin' && <WindowControls state={windowState} />}
  </div>
}

class AppErrorBoundary extends Component<{ children: ReactNode }, { error: unknown }> {
  state = { error: null as unknown }
  static getDerivedStateFromError(error: unknown) { return { error } }
  componentDidCatch(_error: unknown, _info: ErrorInfo) { /* The user gets a recoverable error surface, not diagnostic internals. */ }
  render() {
    if (this.state.error) return <main className="page"><ErrorState error={this.state.error} retry={() => location.reload()} /></main>
    return this.props.children
  }
}

export function App() {
  return <AppErrorBoundary><UiProvider><TooltipProvider><UserProvider><AppContent /></UserProvider></TooltipProvider></UiProvider></AppErrorBoundary>
}
