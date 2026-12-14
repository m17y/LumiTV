import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type Hls from 'hls.js'
import type { LiveCatalogue, LiveChannelView, LiveSourceView } from '../shared/api'
import { pickLiveCandidate, type LiveCandidate } from '../shared/live-candidates'
import { firstPlayable, RACE_WINDOW } from '../shared/live-race'
import { extra } from '../copy.extra'
import { fmt, t } from '../contract/copy'
import { useDeviceLayout } from './device'
import { EmptyState, Icon, IconButton, SelectMenu, Spinner } from './components'
import { go, registerBackHandler } from './router'
import { errorText, useNotify } from './state'

/**
 * Live TV.
 *
 * A channel list is browsed by group and played straight away — there is no episode, no resume
 * position and no danmu, so it shares the transport with on-demand playback but none of its
 * bookkeeping. The player is kept inside this page rather than on its own route so switching a
 * channel never tears down the list behind it.
 *
 * Setting up sources lives in Settings; this page only watches.
 */
export function LivePage() {
  const notify = useNotify()
  const formFactor = useDeviceLayout(window.lumi?.app.platform ?? 'win32')
  const [sources, setSources] = useState<LiveSourceView[] | undefined>(undefined)
  const [catalogue, setCatalogue] = useState<LiveCatalogue | undefined>(undefined)
  const [catalogueError, setCatalogueError] = useState<unknown>(undefined)
  const [loadingCatalogue, setLoadingCatalogue] = useState(false)
  const [group, setGroup] = useState<string>('')
  const [playing, setPlaying] = useState<{ id: string; name: string; line: number; lineCount: number } | undefined>(undefined)

  const openCatalogue = useCallback(async (sourceId: string, refresh = false) => {
    setLoadingCatalogue(true)
    setCatalogueError(undefined)
    try {
      const next = await window.lumi.live.catalogue(sourceId, refresh)
      setCatalogue(next)
      setGroup(current => next.groups.some(entry => entry.name === current) ? current : next.groups[0]?.name ?? '')
    } catch (error) {
      setCatalogue(undefined)
      setCatalogueError(error)
    } finally {
      setLoadingCatalogue(false)
    }
  }, [])

  // 内置源随版本播种，但第一屏不等网络。
  //
  // 刷新要过清单镜像、再拉每条的播放列表，冷启动能到十几秒；以前一直等它，直播页就是一片空白，
  // 看着像根本没有这个功能。先用手上已有的源把墙立起来，网络那份回来再替换。
  useEffect(() => {
    let alive = true
    void (async () => {
      const existing = await window.lumi.live.sources().catch(() => [] as LiveSourceView[])
      if (!alive) return
      if (existing.length) {
        setSources(existing)
        const current = existing.find(source => source.active)
        if (current) void openCatalogue(current.id)
      }
      const seeded = await window.lumi.live.refresh().catch(() => window.lumi.live.sources().catch(() => [] as LiveSourceView[]))
      if (!alive) return
      setSources(seeded)
      const active = seeded.find(source => source.active)
      if (active) await openCatalogue(active.id)
    })()
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 从设置里管理完源回到这里，列表和墙都该是新的。
  useEffect(() => {
    let alive = true
    const reload = () => {
      void window.lumi.live.sources().then(next => {
        if (!alive) return
        setSources(next)
        const active = next.find(source => source.active)
        if (active) void openCatalogue(active.id)
        else { setCatalogue(undefined); setCatalogueError(undefined) }
      }).catch(() => { /* 设置页自己会报错 */ })
    }
    window.addEventListener('focus', reload)
    return () => { alive = false; window.removeEventListener('focus', reload) }
  }, [openCatalogue])

  const activeSource = sources?.find(source => source.active)
  const channels = useMemo(
    () => (catalogue?.channels ?? []).filter(channel => !group || channel.group === group),
    [catalogue, group],
  )
  const playingChannel = useMemo(
    () => playing ? (catalogue?.channels ?? []).find(channel => channel.id === playing.id) : undefined,
    [playing, catalogue],
  )

  useEffect(() => registerBackHandler(() => {
    if (playing) { setPlaying(undefined); return true }
    return false
  }), [playing])

  const [filter, setFilter] = useState('')
  // 分组标签在桌面上铺成四行彩色小字，找台全靠眼睛扫；宽屏改成左侧竖排分组。
  const rail = formFactor !== 'phone'
  const visible = useMemo(() => {
    const query = filter.trim().toLowerCase()
    if (!query) return channels
    return channels.filter(channel => channel.name.toLowerCase().includes(query))
  }, [channels, filter])

  const play = (id: string, name: string, line = 0, lineCount = 1) => setPlaying({ id, name, line, lineCount })

  if (playing) {
    return <LivePlayer
      channel={playing}
      sources={sources ?? []}
      channels={channels}
      group={group}
      groups={catalogue?.groups ?? []}
      phone={formFactor === 'phone'}
      onPick={channel => play(channel.id, channel.name, 0, channel.lineCount)}
      onGroup={setGroup}
      onBack={() => setPlaying(undefined)}
    />
  }

  return <main className="page live-page">
    <div className="page__head">
      <h1 className="page__title">{extra.liveTitle}</h1>
      {activeSource ? <div className="page__actions">
        <button type="button" className="btn btn--ghost" disabled={loadingCatalogue}
          onClick={() => void openCatalogue(activeSource.id, true)}>
          <Icon name="refresh" size="sm" />
          <span>{extra.liveRefresh}</span>
        </button>
        <button type="button" className="btn btn--ghost" onClick={() => go('/settings')}>
          <Icon name="sliders" size="sm" />
          <span>{extra.liveSourcesManage}</span>
        </button>
      </div> : null}
    </div>

    {!sources?.length ? <EmptyState icon="tv" text={extra.liveEmpty}>
      <p className="muted">{extra.liveEmptyHint}</p>
      <button type="button" className="btn" onClick={() => go('/settings')}>{extra.liveSourcesManage}</button>
    </EmptyState> : null}

    {sources?.length && catalogueError ? <div className="notice notice--warn" role="alert">
      <span>{errorText(catalogueError)}</span>
      <button type="button" className="btn btn--ghost" onClick={() => activeSource && void openCatalogue(activeSource.id, true)}>{extra.liveRefresh}</button>
    </div> : null}

    {sources?.length && loadingCatalogue && !catalogue ? <div className="page__loading"><Spinner /><span>{extra.liveLoading}</span></div> : null}

    {catalogue ? <div className="live-browse" data-rail={rail ? 'true' : 'false'}>
      {rail ? <aside className="live-groups" aria-label={extra.liveGroups}>
        <div className="live-groups__list">
          {catalogue.groups.map(entry => <button
            key={entry.name}
            type="button"
            className="live-group"
            aria-pressed={entry.name === group}
            onClick={() => setGroup(entry.name)}
          >
            <span className="live-group__name">{liveGroupLabel(entry.name)}</span>
            <span className="live-group__count">{entry.count}</span>
          </button>)}
        </div>
      </aside> : <nav className="chips" aria-label={extra.liveGroups}>
        {catalogue.groups.map(entry => <button
          key={entry.name}
          type="button"
          className="chip"
          aria-pressed={entry.name === group}
          onClick={() => setGroup(entry.name)}
        >{liveGroupLabel(entry.name)} <span className="chip__count">{entry.count}</span></button>)}
      </nav>}

      <div className="live-main">
        <div className="live-toolbar">
          <label className="live-filter">
            <Icon name="search" size="sm" />
            <input
              type="search"
              value={filter}
              placeholder={extra.liveSearch}
              aria-label={extra.liveSearch}
              onChange={event => setFilter(event.target.value)}
            />
          </label>
          <span className="live-toolbar__count">{fmt(extra.liveChannelCount, { n: visible.length })}</span>
        </div>
        {visible.length ? <div className="live-grid">
          {visible.map(channel => <button
            key={channel.id}
            type="button"
            className="live-card"
            title={channel.lineCount > 1 ? fmt(extra.liveLineCount, { count: channel.lineCount }) : channel.name}
            onClick={() => play(channel.id, channel.name, 0, channel.lineCount)}
          >
            <ChannelLogo src={channel.logo} name={channel.name} />
            <span className="live-card__name">{channel.name}</span>
          </button>)}
        </div> : <EmptyState icon="tv" text={filter.trim() ? extra.liveNoMatch : extra.liveNoChannel} />}
      </div>
    </div> : null}
  </main>
}

/**
 * 分组名里的表情符号是上游清单带进来的（「📺央视频道」「💰央视付费频道」）。
 *
 * 四十多个彩色表情铺成一片，分组之间就没法一眼分清了；显示时只留文字。
 */
function liveGroupLabel(name: string): string {
  return name.replace(/^[\p{Extended_Pictographic}\p{Emoji_Component}\s]+/u, '').trim() || name
}

/**
 * A logo with the channel's first character underneath it.
 *
 * The character is always laid out; the picture is drawn over it. A logo that never arrives —
 * which is common, since these come from hosts nobody maintains — leaves the character showing
 * instead of an empty tile.
 */
/**
 * 台标取不到时显示的占位字。
 *
 * 直接取首字对 CCTV-1…CCTV-17 就是十七个「C」，一排看下去毫无区别；名字末尾本来就是台号，
 * 取它更有用。中文台名没有这种后缀，仍旧取首字。
 */
function channelInitial(name: string): string {
  const tail = name.split(/[-‑–\s]+/).filter(Boolean).pop() ?? name
  return /^[A-Za-z0-9+]{1,3}$/.test(tail) ? tail : name.slice(0, 1)
}

function ChannelLogo({ src, name }: { src: string; name: string }) {
  const [broken, setBroken] = useState(false)
  const [loaded, setLoaded] = useState(false)
  useEffect(() => { setBroken(false); setLoaded(false) }, [src])
  return <span className="live-card__logo">
    <span className="live-card__initial" aria-hidden="true">{channelInitial(name)}</span>
    {src && !broken ? <img
      className="live-card__img"
      src={src}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      data-loaded={loaded ? 'true' : 'false'}
      onLoad={() => setLoaded(true)}
      onError={() => setBroken(true)}
    /> : null}
  </span>
}


/**
 * The live player.
 *
 * Native video controls are the browser's, not ours: on a phone they arrive as a grey slab that
 * ignores the rest of the app. This draws its own, and puts the channels of the current group one
 * tap away so switching never means going back to the wall first.
 */
/**
 * hls.js 的配置，播放和试线路共用一份：延迟压到直播的边沿，重试次数要少——重试多了，一条
 * 死线路就长时间占着「正在加载」，而这正是同时试几条要避开的事。
 */
const HLS_CONFIG = {
  enableWorker: true,
  // Watched from the edge of the broadcast: a deep buffer only adds delay.
  maxBufferLength: 24,
  maxMaxBufferLength: 48,
  backBufferLength: 10,
  manifestLoadPolicy: { default: { maxTimeToFirstByteMs: 8_000, maxLoadTimeMs: 15_000, timeoutRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 }, errorRetry: { maxNumRetry: 1, retryDelayMs: 300, maxRetryDelayMs: 2_000 } } },
  fragLoadPolicy: { default: { maxTimeToFirstByteMs: 10_000, maxLoadTimeMs: 30_000, timeoutRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 }, errorRetry: { maxNumRetry: 2, retryDelayMs: 500, maxRetryDelayMs: 5_000 } } },
}

function LivePlayer({ channel, sources, channels, group, groups, phone, onPick, onGroup, onBack }: {
  channel: { id: string; name: string; line: number; lineCount: number }
  sources: LiveSourceView[]
  channels: LiveChannelView[]
  group: string
  groups: { name: string; count: number }[]
  phone: boolean
  onPick(channel: LiveChannelView): void
  onGroup(name: string): void
  onBack(): void
}) {
  const video = useRef<HTMLVideoElement | null>(null)
  const root = useRef<HTMLElement | null>(null)
  const [waiting, setWaiting] = useState(true)
  const [failed, setFailed] = useState<string | undefined>(undefined)
  const [attempt, setAttempt] = useState(0)
  const [hops, setHops] = useState(0)
  const [paused, setPaused] = useState(false)
  const [muted, setMuted] = useState(false)
  const [immersive, setImmersive] = useState(false)
  // 手机上换台就该在眼皮底下；桌面上画面才是主体，列表按需拉开。
  // 横屏例外：那时候屏幕的全部高度都该给画面，列表退成右侧抽屉。
  const [strip, setStrip] = useState(() => phone && window.innerHeight >= window.innerWidth)
  // 抽屉里的搜索：浙江频道这种分组有 79 个台，翻着找太慢。
  const [stripFilter, setStripFilter] = useState('')
  const [chrome, setChrome] = useState(true)
  // 每次指针动作都算一次「还在看」，用来把自动隐藏的倒计时推后。
  const [activity, setActivity] = useState(0)

  // 换组之后还留着上一组的搜索词，会看到一个空抽屉。
  useEffect(() => setStripFilter(''), [group])

  const stripChannels = useMemo(() => {
    const query = stripFilter.trim().toLowerCase()
    return query ? channels.filter(item => item.name.toLowerCase().includes(query)) : channels
  }, [channels, stripFilter])

  const candidates = useMemo(() => ({ channel, sources, start: channel.line }), [channel, sources])
  const tried = useRef<string[]>([])

  useEffect(() => {
    const element = video.current
    if (!element) return
    let disposed = false
    let instance: Hls | undefined
    tried.current = []
    setWaiting(true)
    setFailed(undefined)

    type Picked = { url: string; key: string; format: 'hls' | 'mp4'; line: number }

    const nextCandidate = async (): Promise<Picked | null> => {
      const candidate = await pickLiveCandidate(candidates, tried.current, id => window.lumi.live.catalogue(id).catch(() => null))
      if (!candidate) return null
      tried.current.push(candidate.key)
      const stream = await window.lumi.live.stream(candidate.channelId, candidate.line, candidate.sourceId)
      return { url: stream.url, key: candidate.key, format: stream.format, line: candidate.line }
    }

    /** 这个壳能不能自己播 HLS：能就不用 hls.js，也就没有「先解析再出画面」那一层。 */
    const playsNatively = (format: 'hls' | 'mp4') =>
      format === 'mp4' || element.canPlayType('application/vnd.apple.mpegurl') !== ''

    let current: Picked | null = null
    // 只有声音没有画面的线路是一片黑，先留着：每条线路都试过之后，能听见总比报错强。
    let audioOnly: Picked | null = null
    let huntForPicture = false

    const attach = async (picked: Picked) => {
      const { url } = picked
      instance?.destroy()
      instance = undefined
      if (!playsNatively(picked.format)) {
        const Hls = (await import('hls.js')).default
        if (disposed) return
        const live = new Hls(HLS_CONFIG)
        instance = live
        live.on(Hls.Events.ERROR, (_event, error) => {
          if (!error.fatal || disposed) return
          void advance()
        })
        live.loadSource(url)
        live.attachMedia(element)
      } else {
        element.src = url
        element.addEventListener('error', () => { if (!disposed) void advance() }, { once: true })
      }
      await element.play().catch(() => { /* Autoplay may be refused until the viewer taps. */ })
      setWaiting(false)
    }

    /**
     * 这条线路到底能不能出画面。
     *
     * HLS 要真下下来一个分片才算数——清单 200、每个分片 404 是最常见的死法；直链让 video 自己报。
     * 测完把用过的元素和实例全拆掉，别留一条在后台偷偷占带宽。
     */
    const probeLine = (picked: Picked, signal: AbortSignal): Promise<boolean> => new Promise(resolve => {
      let settled = false
      const tester = document.createElement('video')
      tester.muted = true
      tester.playsInline = true
      const cleanup = () => {
        instance?.destroy()
        instance = undefined
        tester.removeAttribute('src')
        tester.load()
      }
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        cleanup()
        resolve(ok)
      }
      const onAbort = () => finish(false)
      signal.addEventListener('abort', onAbort)

      if (playsNatively(picked.format)) {
        tester.addEventListener('loadeddata', () => finish(tester.videoWidth > 0), { once: true })
        tester.addEventListener('error', () => finish(false), { once: true })
        tester.src = picked.url
        return
      }
      void import('hls.js').then(module => {
        if (settled) return
        const Hls = module.default
        const live = new Hls(HLS_CONFIG)
        instance = live
        live.on(Hls.Events.FRAG_LOADED, () => finish(true))
        live.on(Hls.Events.ERROR, (_event, error) => { if (error.fatal) finish(false) })
        live.loadSource(picked.url)
        live.attachMedia(tester)
      }).catch(() => finish(false))
    })

    /** 逐条往下试，线路自己挂了、或者上面的定时兜底触发时走这里。 */
    const advance = async () => {
      try {
        let picked = await nextCandidate()
        if (disposed) return
        if (!picked) {
          if (audioOnly) { picked = { ...audioOnly, key: 'audio-only' }; huntForPicture = false }
          else { setFailed(extra.livePlayFailed); setWaiting(false); return }
        }
        setHops(picked.line)
        current = picked
        await attach(picked)
      } catch {
        if (!disposed) void advance().catch(() => setFailed(extra.livePlayFailed))
      }
    }

    /**
     * 首批候选同时开，谁先出画面用谁。
     *
     * 上游清单里死线路极多，逐条试等于把观众钉在十几秒的黑屏上；同时开三条通常两三秒就有结果，
     * 一旦有结果其余立刻拆掉。
     */
    const startPlayback = async () => {
      const batch: Picked[] = []
      for (let index = 0; index < RACE_WINDOW; index++) {
        const picked = await nextCandidate()
        if (!picked) break
        batch.push(picked)
      }
      if (disposed) return
      if (!batch.length) {
        if (audioOnly) { current = { ...audioOnly, key: 'audio-only' }; await attach(current); return }
        setFailed(extra.livePlayFailed)
        setWaiting(false)
        return
      }
      let chosen = batch[0]!
      if (batch.length > 1) {
        const raced = await firstPlayable(batch, (candidate, signal) => {
          const picked = batch.find(item => item.key === candidate.key)
          return picked ? probeLine(picked, signal) : Promise.resolve(false)
        })
        if (disposed) return
        const winner = raced.winner ? batch.find(item => item.key === raced.winner) : undefined
        if (winner) chosen = winner
      }
      if (disposed) return
      setHops(chosen.line)
      current = chosen
      await attach(chosen)
    }

    void startPlayback()
    const guards = [9_000, 16_000, 24_000].map(delay => setTimeout(() => {
      if (disposed) return
      if (element.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) void advance()
    }, delay))
    const audioGuard = setTimeout(() => {
      if (disposed || huntForPicture) return
      if (element.readyState >= 2 && element.videoWidth === 0 && current) {
        audioOnly = current
        huntForPicture = true
        void advance()
      }
    }, 7_000)
    const stopWaiting = () => setWaiting(false)
    element.addEventListener('playing', stopWaiting)
    return () => {
      disposed = true
      for (const guard of guards) clearTimeout(guard)
      clearTimeout(audioGuard)
      element.removeEventListener('playing', stopWaiting)
      instance?.destroy()
      element.removeAttribute('src')
      element.load()
    }
    // attempt 只在观众点「重试」时变化，用来重新走一遍候选线路
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel.id, channel.line, sources, attempt, candidates])

  // 播放状态由元素回报，不靠猜：自动播放可能被拒，线路也可能自己停。
  useEffect(() => {
    const element = video.current
    if (!element) return
    const sync = () => { setPaused(element.paused); setMuted(element.muted) }
    sync()
    const events = ['play', 'pause', 'volumechange', 'emptied'] as const
    for (const name of events) element.addEventListener(name, sync)
    return () => { for (const name of events) element.removeEventListener(name, sync) }
  }, [])

  useEffect(() => {
    const sync = () => setImmersive(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', sync)
    return () => document.removeEventListener('fullscreenchange', sync)
  }, [])

  // 控件自己让开：暂停、出错、缓冲时留着，正常播放时三秒多后隐去。
  useEffect(() => {
    if (!chrome || paused || failed || waiting) return
    const timer = setTimeout(() => setChrome(false), 3_800)
    return () => clearTimeout(timer)
  }, [chrome, paused, failed, waiting, strip, activity])

  // 桌面上鼠标一动就该把控件带回来；手机上点画面同理，走的是 tapStage。
  useEffect(() => {
    const element = root.current
    if (!element) return
    const wake = () => {
      setChrome(true)
      setActivity(value => value + 1)
    }
    element.addEventListener('pointermove', wake)
    return () => element.removeEventListener('pointermove', wake)
  }, [])

  const toggle = () => {
    const element = video.current
    if (!element) return
    if (element.paused) void element.play().catch(() => { /* 观众可以再点一次 */ })
    else element.pause()
    setChrome(true)
  }

  const toggleMute = () => {
    const element = video.current
    if (!element) return
    element.muted = !element.muted
    setChrome(true)
  }

  const toggleFullscreen = () => {
    if (document.fullscreenElement) { void document.exitFullscreen().catch(() => setImmersive(false)); return }
    if (immersive) { setImmersive(false); return }
    const target = root.current
    // 有些壳不支持全屏 API；那就用样式铺满，别让按钮变成死的。
    if (target?.requestFullscreen) void target.requestFullscreen().catch(() => setImmersive(true))
    else setImmersive(true)
  }

  const tapStage = () => {
    if (!chrome) { setChrome(true); return }
    if (paused) { void video.current?.play().catch(() => {}); return }
    setChrome(false)
  }

  return <main ref={root} className="live-player" data-immersive={immersive ? '' : undefined}>
    <div className="live-stage" onClick={tapStage}>
      <video ref={video} className="live-stage__video" playsInline autoPlay />

      {failed ? <div className="live-stage__error" role="alert">
        <p>{failed}</p>
        <div className="live-stage__error-actions">
          <button type="button" className="btn" onClick={event => { event.stopPropagation(); setAttempt(value => value + 1) }}>{extra.liveRetry}</button>
          <button type="button" className="btn btn--ghost" onClick={event => { event.stopPropagation(); onBack() }}>{extra.liveBackToList}</button>
        </div>
      </div> : null}

      {waiting && !failed ? <div className="live-stage__center"><span className="spinner" role="status" aria-label={extra.liveLoading} /></div> : null}
      {!waiting && !failed && paused ? <div className="live-stage__center" aria-hidden="true">
        <span className="live-stage__play"><Icon name="play" size="xl" /></span>
      </div> : null}

      <div className="live-chrome" data-hidden={chrome ? undefined : ''}>
        <header className="live-top">
          <IconButton name="arrow-left" className="icon-btn--lg" label={t.action.back} onClick={onBack} />
          <div className="live-top__meta">
            <span className="live-top__name">{channel.name}</span>
            {hops > 0 ? <span className="live-top__line">{extra.liveLine} {hops + 1}</span> : null}
          </div>
          <IconButton name="tv" className="icon-btn--lg" label={extra.liveSwitchChannel} onClick={() => setStrip(value => !value)} />
        </header>

        <footer className="live-bar">
          <IconButton name={paused ? 'play' : 'pause'} className="icon-btn--lg" label={paused ? t.player.play : t.player.pause} onClick={toggle} />
          <IconButton name={muted ? 'volume-mute' : 'volume'} className="icon-btn--lg" label={muted ? t.player.unmute : t.player.mute} onClick={toggleMute} />
          <IconButton name="episodes" className="icon-btn--lg" label={extra.liveSwitchChannel} aria-pressed={strip} onClick={() => setStrip(open => !open)} />
          <span className="live-bar__badge"><span className="live-bar__dot" aria-hidden="true" />{extra.liveOnAir}</span>
          <IconButton name={immersive ? 'fullscreen-exit' : 'fullscreen'} className="icon-btn--lg" label={immersive ? t.player.exitFullscreen : t.player.fullscreen} onClick={toggleFullscreen} />
        </footer>
      </div>
    </div>

    <section className="live-strip" data-open={strip ? '' : undefined} aria-label={extra.liveSwitchChannel}>
      <header className="live-strip__head">
        <SelectMenu
          className="live-strip__picker"
          label={extra.liveGroups}
          value={group}
          items={groups.map(entry => ({ value: entry.name, label: `${liveGroupLabel(entry.name)} · ${entry.count}` }))}
          onChange={onGroup}
        >
          <span className="live-strip__group">{group ? liveGroupLabel(group) : extra.liveTitle}</span>
          <Icon name="chevron-down" size="sm" />
        </SelectMenu>
        <span className="live-strip__count">{fmt(extra.liveChannelCount, { n: channels.length })}</span>
        <IconButton name="close" size="sm" label={extra.liveStripClose} onClick={() => setStrip(false)} />
      </header>
      {channels.length > 12 ? <label className="live-strip__search">
        <Icon name="search" size="sm" />
        <input
          type="search"
          value={stripFilter}
          placeholder={extra.liveSearch}
          aria-label={extra.liveSearch}
          onChange={event => setStripFilter(event.target.value)}
        />
      </label> : null}
      {/* 正在播的台可能不在当前分组里：钉一条在最上面，换组时不会看不见自己在看什么。 */}
      {stripChannels.some(item => item.id === channel.id) ? null : <div className="live-strip__now">
        <span className="live-strip__now-dot" aria-hidden="true" />
        <span className="live-strip__now-name">{channel.name}</span>
      </div>}
      {stripChannels.length ? <div className="live-strip__grid">
        {stripChannels.map(item => <button
          key={item.id}
          type="button"
          className="live-strip__item"
          aria-current={item.id === channel.id ? 'true' : undefined}
          onClick={() => onPick(item)}
        >{item.name}</button>)}
      </div> : <p className="live-strip__empty">{extra.liveNoMatch}</p>}
    </section>
  </main>
}



