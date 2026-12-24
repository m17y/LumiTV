import { useCallback, useEffect, useRef, useState, type CSSProperties, type TouchEvent } from 'react'
import { Dialog } from '@base-ui/react/dialog'
import type { HongguoDetail, HongguoEpisode, HongguoList, HongguoPlayback, HongguoSeries } from '../shared/api'
import { HONGGUO_KINDS } from '../shared/hongguo'
import { t } from '../contract/copy'
import { clock } from '../contract/rules'
import { SEEK_STEP_SECONDS } from '../contract/constants'
import { extra } from '../copy.extra'
import { dataAttr, EmptyState, EpisodeRangeBar, ErrorState, Icon, IconButton, MediaImage, pagedEpisodeRanges, SkeletonGrid, Spinner, Tabs } from './components'
import { isMobilePlatform, useDeviceLayout } from './device'
import { go, registerBackHandler } from './router'
import { errorText, useNotify, useRemote, useUser } from './state'

const KIND_LABELS: Record<string, string> = {
  'real-drama': extra.hongguoKindReal,
  'comic-drama': extra.hongguoKindComic,
  'ai-drama': extra.hongguoKindAi,
}

/** 红果没有豆瓣条目，所以不走 MediaCard：卡片直接用剧集自己的字段。 */
function SeriesCard({ series }: { series: HongguoSeries }) {
  const sub = series.episodes > 0 ? extra.hongguoEpisodes.replace('{n}', String(series.episodes)) : series.tags.slice(0, 2).join(' · ')
  return <div className="card" data-id={series.id}>
    <a className="card__link" href={'#/hongguo/' + series.id}>
      <div className="card__media">
        <MediaImage src={series.cover} className="card__img" fallback={<span className="card__fallback">{series.title}</span>} />
        {series.freeEpisodes > 0 && <span className="tag">{extra.hongguoPreviewOnly}</span>}
        {series.rating > 0 && <span className="card__score">{series.rating.toFixed(1)}</span>}
      </div>
      <div className="card__title" title={series.title}>{series.title}</div>
      {sub && <div className="card__sub" title={sub}>{sub}</div>}
    </a>
  </div>
}

/**
 * 红果短剧栏目。官方网页版给的是目录、简介和前几集试看；
 * 整集要签名，未签名的请求上游一律回空，所以这里不假装能播全集。
 */
export function HongguoPage({ params }: { params: URLSearchParams }) {
  const { state } = useUser()
  const formFactor = useDeviceLayout(window.lumi?.app.platform ?? 'win32')
  const isPhone = formFactor === 'phone'
  const experimental = state.settings.hongguoExperimental === true && typeof window.lumi.hongguo?.episodes === 'function'
  const requested = params.get('kind') ?? HONGGUO_KINDS[0].key
  const kind = HONGGUO_KINDS.some(entry => entry.key === requested) ? requested : HONGGUO_KINDS[0].key
  const [pages, setPages] = useState<HongguoList[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>(null)
  const [revision, setRevision] = useState(0)
  const [more, setMore] = useState(false)

  useEffect(() => {
    let live = true
    setPages([]); setLoading(true); setError(null)
    const api = window.lumi.hongguo
    if (!api) { setLoading(false); setError(new Error(extra.hongguoEmpty)); return }
    void api.list(kind, 1).then(first => {
      if (live) setPages([first])
    }, problem => { if (live) setError(problem) }).finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [kind, revision])

  const loadMore = useCallback(async () => {
    const seen = pages[pages.length - 1]
    const api = window.lumi.hongguo
    if (!seen || !api || more || seen.page >= seen.totalPages) return
    setMore(true)
    try {
      const next = await api.list(kind, seen.page + 1)
      setPages(current => [...current, next])
    } catch { /* 下一页失败不影响已经到手的几页 */ } finally { setMore(false) }
  }, [kind, more, pages])

  const series = pages.flatMap(page => page.series)
  const last = pages[pages.length - 1]
  const kinds = HONGGUO_KINDS.map(entry => ({ key: entry.key, label: KIND_LABELS[entry.key] ?? entry.name }))
  return <main className="page">
    {isPhone
      ? <h1 className="sr-only">{extra.navHongguo}</h1>
      : <header className="page__head">
        <h1 className="page__title">{extra.navHongguo}</h1>
        <div className="page__tools">
          <Tabs variant="plain" value={kind} items={kinds.map(entry => ({ value: entry.key, label: entry.label }))} onChange={value => go('/hongguo?kind=' + value, { replace: true })} />
        </div>
      </header>}
    {isPhone && <div className="filters hongguo__kinds">
      <div className="filters__row" role="group" aria-label={extra.navHongguo}>
        <div className="filters__chips">
          {kinds.map(entry => <button key={entry.key} className="chip" aria-pressed={kind === entry.key} onClick={() => go('/hongguo?kind=' + entry.key, { replace: true })}>{entry.label}</button>)}
        </div>
      </div>
    </div>}
    <p className="hongguo__note">{experimental ? extra.hongguoExperimentalIntro : extra.hongguoIntro}</p>
    {loading ? <SkeletonGrid /> : error ? <ErrorState error={error} retry={() => setRevision(value => value + 1)} /> : series.length === 0 ? <EmptyState text={extra.hongguoEmpty} /> : <div className="fade-in">
      <div className="grid grid--poster">{series.map(item => <SeriesCard key={item.id} series={item} />)}</div>
      {last && last.page < last.totalPages
        ? <div className="hongguo__more">{more ? <Spinner /> : <button className="btn" onClick={() => void loadMore()}>{extra.hongguoLoadMore}</button>}</div>
        : null}
    </div>}
  </main>
}

function PreviewPlayer({ detail, episode, onSelect }: { detail: HongguoDetail; episode: number; onSelect: (episode: number) => void }) {
  const current = detail.previews.find(entry => entry.episode === episode) ?? detail.previews[0]
  if (!current) return <p className="hongguo__note">{extra.hongguoNoPreview}</p>
  return <section className="section">
    <header className="section__head"><div className="section__title-row"><h2 className="section__title">{extra.hongguoPreviewOnly}</h2></div></header>
    <div className="section__body">
      <video key={current.url} className="hongguo__video" src={current.url} controls playsInline preload="metadata" />
      <p className="hongguo__note">{extra.hongguoPreviewHint}</p>
      <div className="eps fade-in" key={'eps-' + detail.id}>
        {detail.previews.map(entry => <button key={entry.episode} className="ep" aria-current={entry.episode === current.episode ? 'true' : undefined} data-current={dataAttr(entry.episode === current.episode)} onClick={() => onSelect(entry.episode)}>{entry.episode}</button>)}
      </div>
    </div>
  </section>
}

/** 实验播放器共用状态：分集、取流、选集。桌面与手机同一套数据，只换外壳。 */
function useHongguoExperiment(detail: HongguoDetail) {
  const api = window.lumi.hongguo
  const [episodes, setEpisodes] = useState<HongguoEpisode[]>()
  const [error, setError] = useState<unknown>(null)
  const [revision, setRevision] = useState(0)
  const [current, setCurrent] = useState(1)
  const [rangeFrom, setRangeFrom] = useState(1)
  const [playback, setPlayback] = useState<HongguoPlayback>()
  const [preparing, setPreparing] = useState(false)
  const [playError, setPlayError] = useState<unknown>(null)
  const ticket = useRef(0)

  useEffect(() => {
    let live = true
    setEpisodes(undefined); setError(null)
    if (!api?.episodes) { setError(new Error(extra.hongguoExperimentalOff)); return }
    void api.episodes(detail.id).then(list => {
      if (!live) return
      setEpisodes(list)
      const first = list.find(entry => entry.playable) ?? list[0]
      if (first) setCurrent(first.number)
    }, problem => { if (live) setError(problem) })
    return () => { live = false }
  }, [detail.id, revision])

  const play = useCallback((number: number) => {
    if (!api?.play) return
    const mine = ++ticket.current
    setCurrent(number); setRangeFrom(Math.floor((number - 1) / 50) * 50 + 1)
    setPlayback(undefined); setPlayError(null); setPreparing(true)
    void api.play(detail.id, number).then(result => {
      if (mine !== ticket.current) return
      setPlayback(result); setPreparing(false)
    }, problem => {
      if (mine !== ticket.current) return
      setPlayError(problem); setPreparing(false)
    })
  }, [detail.id])

  return { episodes, error, retry: () => setRevision(value => value + 1), current, rangeFrom, setRangeFrom, playback, preparing, playError, play }
}

/** 窗口级全屏（和主播放器同一套）；第二个参数是手机端全屏后要锁的方向。 */
function useWindowFullscreen() {
  const [expanded, setExpanded] = useState(false)
  const expandedRef = useRef(false)
  const notify = useNotify()
  expandedRef.current = expanded

  useEffect(() => {
    const remove = window.lumi.window.subscribe(value => setExpanded(value.fullscreen))
    void window.lumi.window.getState().then(value => setExpanded(value.fullscreen)).catch(() => {})
    return remove
  }, [])

  useEffect(() => () => {
    if (expandedRef.current) void window.lumi.window.fullscreen(false).catch(() => {})
  }, [])

  const setFullscreen = useCallback((value: boolean, orientation?: 'portrait' | 'landscape') => {
    void window.lumi.window.fullscreen(value, orientation).catch(problem => notify(errorText(problem)))
  }, [notify])

  return { expanded, setFullscreen }
}

/** 桌面端实验：签名取流 + 本地解密的全集播放器。只有设置里打开开关、又有桌面桥时才出现。 */
function ExperimentalPlayer({ detail, autoNext }: { detail: HongguoDetail; autoNext: boolean }) {
  const { episodes, error, retry, current, rangeFrom, setRangeFrom, playback, preparing, playError, play } = useHongguoExperiment(detail)
  const { expanded, setFullscreen } = useWindowFullscreen()

  // .page 自己是独立的层叠上下文（isolation: isolate），只靠视频的 z-index 盖不过顶栏。
  // 全屏时给 .app 打一个标记：顶栏收起，整页抬到顶栏这一层之上。
  useEffect(() => {
    const root = document.querySelector('.app')
    if (!root) return
    root.toggleAttribute('data-hongguo-fullscreen', expanded)
    return () => { root.removeAttribute('data-hongguo-fullscreen') }
  }, [expanded])

  useEffect(() => {
    const keyboard = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target as HTMLElement
      if (target.matches?.('input,textarea,[contenteditable=true]')) return
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key
      if (key === 'f') { event.preventDefault(); setFullscreen(!expanded) }
      else if (key === 'Escape' && expanded) { event.preventDefault(); setFullscreen(false) }
    }
    document.addEventListener('keydown', keyboard)
    return () => document.removeEventListener('keydown', keyboard)
  }, [expanded, setFullscreen])

  if (error) return <section className="section"><header className="section__head"><div className="section__title-row"><h2 className="section__title">{extra.hongguoExperimentalEpisodes}</h2></div></header><ErrorState error={error} retry={retry} /></section>
  if (!episodes) return <section className="section"><header className="section__head"><div className="section__title-row"><h2 className="section__title">{extra.hongguoExperimentalEpisodes}</h2></div></header><Spinner /></section>
  const ranges = pagedEpisodeRanges(episodes.length, 50)
  const visible = episodes.slice(rangeFrom - 1, rangeFrom - 1 + 50)
  const next = episodes.find(entry => entry.number === current + 1 && entry.playable)
  return <section className="section">
    <header className="section__head"><div className="section__title-row"><h2 className="section__title">{extra.hongguoExperimentalEpisodes}</h2></div></header>
    <div className="section__body">
      <p className="hongguo__note">{extra.hongguoExperimentalIntro}</p>
      {preparing && <div className="hongguo__preparing" role="status"><span className="spinner spinner--sm" aria-hidden="true" /><span>{extra.hongguoExperimentalPreparing}</span></div>}
      {playError ? <ErrorState error={playError} retry={() => play(current)} /> : null}
      {expanded && <IconButton name="fullscreen-exit" className="icon-btn--lg hongguo__stage-exit" label={t.player.exitFullscreen} shortcut="F" onClick={() => setFullscreen(false)} />}
      {playback
        ? <>
          <video key={playback.url} className={expanded ? 'hongguo__video hongguo__video--expanded' : 'hongguo__video'} src={playback.url} controls controlsList="nofullscreen" autoPlay playsInline onEnded={() => { if (autoNext && next) play(next.number) }} />
          {!expanded && <div className="hongguo__actions"><button className="btn btn--sm" onClick={() => setFullscreen(true)}><Icon name="fullscreen" />{t.player.fullscreen}<kbd className="kbd">F</kbd></button></div>}
        </>
        : !preparing && !playError
          ? <div className="hongguo__actions"><button className="btn btn--primary" onClick={() => play(current)}><Icon name="play" />{extra.hongguoExperimentalStart.replace('{n}', String(current))}</button></div>
          : null}
      {ranges.length > 1 && <EpisodeRangeBar ranges={ranges} activeFrom={rangeFrom} onSelect={from => setRangeFrom(from)} />}
      <div className="eps fade-in" key={'hg-eps-' + detail.id}>
        {visible.map(entry => <button key={entry.number} className="ep" disabled={!entry.playable} aria-current={entry.number === current ? 'true' : undefined} data-current={dataAttr(entry.number === current)} onClick={() => play(entry.number)}>{entry.number}</button>)}
      </div>
      <p className="hongguo__note">{extra.hongguoExperimentalNode}</p>
    </div>
  </section>
}

/** 手机 / 平板上的红果观看页：在画面上滑一下换集（上滑下一集，下滑上一集）。 */
function useEpisodeSwipe(onPrevious?: () => void, onNext?: () => void) {
  const swipe = useRef<{ x: number; y: number; at: number } | null>(null)
  const onTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    if (event.touches.length !== 1) { swipe.current = null; return }
    const target = event.target as Element | null
    if (target?.closest('button, a, input, .seek, .player__bottom, .hongguo-watch__overlay')) { swipe.current = null; return }
    const touch = event.touches[0]!
    swipe.current = { x: touch.clientX, y: touch.clientY, at: Date.now() }
  }
  const onTouchEnd = (event: TouchEvent<HTMLDivElement>) => {
    const start = swipe.current
    swipe.current = null
    if (!start) return
    const touch = event.changedTouches[0]
    if (!touch) return
    const dx = touch.clientX - start.x
    const dy = touch.clientY - start.y
    if (Math.abs(dy) < 48 || Math.abs(dy) < Math.abs(dx) * 1.25) return
    if (Date.now() - start.at > 900) return
    if (dy < 0) onNext?.()
    else onPrevious?.()
  }
  return { onTouchStart, onTouchEnd, onTouchCancel: () => { swipe.current = null } }
}

/** 手机/平板：和普通条目一样，上面是播放器，下面滚动标题、简介与选集。 */
function HongguoMobilePlayer({ detail, autoNext }: { detail: HongguoDetail; autoNext: boolean }) {
  const { episodes, error, retry, current, rangeFrom, setRangeFrom, playback, preparing, playError, play } = useHongguoExperiment(detail)
  const { expanded, setFullscreen } = useWindowFullscreen()
  const [sheetOpen, setSheetOpen] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)
  const [paused, setPaused] = useState(true)
  const [position, setPosition] = useState(0)
  const [duration, setDuration] = useState(0)
  const [dragPosition, setDragPosition] = useState<number | null>(null)

  // 普通播放页的舞台始终是 16:9（竖屏片源在黑边里居中）。红果沿用同一套格式，
  // 只有全屏时按视频方向锁竖/横屏。
  const requestFullscreen = useCallback((value: boolean) => {
    const video = videoRef.current
    const ratio = video && video.videoWidth > 0 && video.videoHeight > 0 ? video.videoWidth / video.videoHeight : 16 / 9
    setFullscreen(value, value ? (ratio >= 1 ? 'landscape' : 'portrait') : undefined)
  }, [setFullscreen])

  // 手机上不用原生控件条：进度条、播放键和右下角的放大按钮都沿用普通播放页那一套。
  const togglePlay = () => {
    const video = videoRef.current
    if (!video) return
    if (video.paused) void video.play().catch(() => {})
    else video.pause()
  }

  const seekTo = (value: number) => {
    const video = videoRef.current
    if (!video) return
    const limit = Number.isFinite(video.duration) ? video.duration : 0
    const nextTime = Math.min(Math.max(value, 0), limit)
    video.currentTime = nextTime
    setPosition(nextTime)
  }

  const seekRatio = (event: { clientX: number; currentTarget: HTMLDivElement }) => {
    const bounds = event.currentTarget.getBoundingClientRect()
    return bounds.width > 0 ? Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width)) : 0
  }

  useEffect(() => {
    setPosition(0)
    setDuration(0)
    setDragPosition(null)
    setPaused(true)
  }, [playback?.url])

  useEffect(() => {
    if (!expanded) return
    return registerBackHandler(() => { setFullscreen(false); return true })
  }, [expanded, setFullscreen])

  useEffect(() => {
    if (!sheetOpen) return
    return registerBackHandler(() => { setSheetOpen(false); return true })
  }, [sheetOpen])

  const episodeList = episodes ?? []
  const currentIndex = episodeList.findIndex(entry => entry.number === current)
  const next = currentIndex >= 0 ? episodeList.slice(currentIndex + 1).find(entry => entry.playable) : undefined
  const previous = currentIndex > 0 ? episodeList.slice(0, currentIndex).reverse().find(entry => entry.playable) : undefined
  const swipeHandlers = useEpisodeSwipe(previous ? () => play(previous.number) : undefined, next ? () => play(next.number) : undefined)

  if (error) return <main className="mobile-watch hongguo-watch">
    <div className="mobile-watch__stage"><div className="mobile-watch__player hongguo-watch__player">
      <div className="hongguo-watch__overlay"><IconButton name="arrow-left" className="hongguo-watch__button" label={t.action.back} onClick={() => go('/hongguo')} /></div>
    </div></div>
    <div className="mobile-watch__body"><ErrorState error={error} retry={retry} /></div>
  </main>
  if (!episodes) return <main className="mobile-watch hongguo-watch">
    <div className="mobile-watch__stage"><div className="mobile-watch__player hongguo-watch__player">
      <div className="hongguo-watch__overlay"><IconButton name="arrow-left" className="hongguo-watch__button" label={t.action.back} onClick={() => go('/hongguo')} /></div>
    </div></div>
    <div className="mobile-watch__body"><Spinner /></div>
  </main>

  const ranges = pagedEpisodeRanges(episodes.length, 50)
  const visible = episodes.slice(rangeFrom - 1, rangeFrom - 1 + 50)
  const episodeButtons = (pick: (number: number) => void) => visible.map(entry => <button key={entry.number} className="ep" disabled={!entry.playable} aria-current={entry.number === current ? 'true' : undefined} data-current={dataAttr(entry.number === current)} onClick={() => pick(entry.number)}>{entry.number}</button>)

  return <Dialog.Root open={sheetOpen} onOpenChange={setSheetOpen}>
    <main className="mobile-watch hongguo-watch" data-fullscreen={dataAttr(expanded)}>
      <div className="mobile-watch__stage">
        <div className="mobile-watch__player hongguo-watch__player player" data-embedded={dataAttr(true)} data-mini={dataAttr(!expanded)} data-paused={dataAttr(paused)} {...swipeHandlers}>
          {playback
            ? <video ref={videoRef} key={playback.url} className="hongguo__video hongguo__video--watch" src={playback.url} autoPlay playsInline
              onEnded={() => { if (autoNext && next) play(next.number) }}
              onTimeUpdate={event => setPosition(event.currentTarget.currentTime)}
              onDurationChange={event => { const value = event.currentTarget.duration; if (Number.isFinite(value)) setDuration(value) }}
              onPlay={() => setPaused(false)}
              onPause={() => setPaused(true)} />
            : preparing
              ? <div className="hongguo-watch__status" role="status"><span className="spinner" aria-hidden="true" /><span>{extra.hongguoExperimentalPreparing}</span></div>
              : playError
                ? <div className="hongguo-watch__status"><ErrorState error={playError} retry={() => play(current)} /></div>
                : <div className="hongguo-watch__status"><button className="btn btn--primary" onClick={() => play(current)}><Icon name="play" />{extra.hongguoExperimentalStart.replace('{n}', String(current))}</button></div>}
          <div className="hongguo-watch__overlay">
            <IconButton name={expanded ? 'fullscreen-exit' : 'arrow-left'} className="hongguo-watch__button" label={expanded ? t.player.exitFullscreen : t.action.back} onClick={() => { if (expanded) requestFullscreen(false); else go('/hongguo') }} />
            <div className="hongguo-watch__overlay-end">
              {next && <button type="button" className="hongguo-watch__button" onClick={() => play(next.number)}>{t.player.next}</button>}
              <button type="button" className="hongguo-watch__button hongguo-watch__episodes" onClick={() => setSheetOpen(true)}><Icon name="episodes" /><span>{t.player.episodes}</span></button>
            </div>
          </div>
          {playback && <>
            <div className="player__shade" aria-hidden="true" />
            <div className="player__center">
              <button type="button" className="player__bigplay" aria-label={paused ? t.player.play : t.player.pause} tabIndex={-1} onClick={togglePlay}><Icon name="play" /></button>
            </div>
            <div className="player__bottom">
              <div className="seek" role="slider" tabIndex={0} aria-label={t.player.seek} aria-valuemin={0} aria-valuemax={Math.round(duration)} aria-valuenow={Math.round(dragPosition ?? position)} aria-valuetext={clock(dragPosition ?? position)} data-dragging={dataAttr(dragPosition !== null)}
                style={{ '--p': (duration > 0 ? Math.min(100, Math.max(0, 100 * (dragPosition ?? position) / duration)) : 0) + '%' } as CSSProperties}
                onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); setDragPosition(seekRatio(event) * duration) }}
                onPointerMove={event => { if (dragPosition !== null) setDragPosition(seekRatio(event) * duration) }}
                onPointerUp={event => { if (dragPosition !== null) { seekTo(seekRatio(event) * duration); setDragPosition(null) } }}
                onPointerCancel={() => setDragPosition(null)}
                onKeyDown={event => {
                  if (event.ctrlKey || event.metaKey || event.altKey) return
                  const step = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? SEEK_STEP_SECONDS : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -SEEK_STEP_SECONDS : 0
                  if (!step && event.key !== 'Home' && event.key !== 'End') return
                  event.preventDefault()
                  seekTo(event.key === 'Home' ? 0 : event.key === 'End' ? duration : position + step)
                }}>
                <div className="seek__track"><i className="seek__played" /></div>
                <i className="seek__thumb" />
              </div>
              <div className="player__bar">
                <div className="player__group">
                  <IconButton name={paused ? 'play' : 'pause'} className="player__play" label={paused ? t.player.play : t.player.pause} shortcut="Space" onClick={togglePlay} side="top" />
                  <div className="player__time"><time>{clock(dragPosition ?? position)}</time><span>{duration > 0 ? ' / ' + clock(duration) : ''}</span></div>
                </div>
                <div className="player__group">
                  {!expanded && <IconButton name="fullscreen" label={t.player.fullscreen} shortcut="F" onClick={() => requestFullscreen(true)} side="top" />}
                </div>
              </div>
            </div>
          </>}
        </div>
      </div>
      <div className="mobile-watch__body" inert={expanded}>
        <section className="watch-head">
          <div className="watch-head__row">
            <h1 className="watch-head__title">{detail.title}</h1>
          </div>
          <p className="detail__meta watch-head__meta">
            <span>{extra.hongguoEpisodes.replace('{n}', String(detail.episodes || detail.previews.length))}</span>
            {detail.rating > 0 && <span>{detail.rating.toFixed(1)}</span>}
            {detail.tags.length > 0 && <span>{detail.tags.join(' · ')}</span>}
          </p>
          {detail.intro && <p className="detail__synopsis">{detail.intro}</p>}
          <div className="hongguo__actions">
            <button className="btn" onClick={() => { void window.lumi.hongguo?.open(detail.id) }}><Icon name="external" />{extra.hongguoOpenApp}</button>
          </div>
        </section>
        <section className="section">
          <header className="section__head">
            <div className="section__title-row">
              <h2 className="section__title">{t.detail.episodes}</h2>
              <span className="watch-eps__count">{extra.hongguoEpisodes.replace('{n}', String(detail.episodes || detail.previews.length))}</span>
            </div>
          </header>
          {ranges.length > 1 && <EpisodeRangeBar ranges={ranges} activeFrom={rangeFrom} onSelect={setRangeFrom} />}
          <div className="section__body">
            <div className="eps fade-in" key={'hg-eps-' + detail.id}>{episodeButtons(number => play(number))}</div>
          </div>
        </section>
        <p className="hongguo__note hongguo-watch__note">{extra.hongguoExperimentalIntro}</p>
        <p className="hongguo__note hongguo-watch__note">{extra.hongguoExperimentalNode}</p>
        <p className="hongguo__note hongguo-watch__note">{extra.hongguoSwipeHint}</p>
      </div>
    </main>
    <Dialog.Portal>
      <Dialog.Backdrop className="hongguo__sheet-scrim" />
      <Dialog.Popup className="player__panel player__panel--dialog">
        <div className="player__panel-head">
          <div className="player__panel-heading">
            <Dialog.Title className="player__panel-title">{t.player.episodes}</Dialog.Title>
            <span className="player__panel-count">{extra.hongguoEpisodes.replace('{n}', String(detail.episodes || episodes.length))}</span>
          </div>
          <Dialog.Close className="icon-btn" aria-label={t.action.close}><Icon name="close" /></Dialog.Close>
        </div>
        {ranges.length > 1 && <EpisodeRangeBar ranges={ranges} activeFrom={rangeFrom} onSelect={setRangeFrom} />}
        <div className="player__panel-body">
          <div className="eps fade-in" key={'hg-sheet-' + detail.id}>{episodeButtons(number => { play(number); setSheetOpen(false) })}</div>
        </div>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>
}

function HongguoMobilePreview({ detail }: { detail: HongguoDetail }) {
  const [episode, setEpisode] = useState(detail.previews[0]?.episode ?? 1)
  const current = detail.previews.find(entry => entry.episode === episode) ?? detail.previews[0]
  const previewIndex = detail.previews.findIndex(entry => entry.episode === episode)
  const nextPreview = previewIndex >= 0 ? detail.previews[previewIndex + 1] : undefined
  const previousPreview = previewIndex > 0 ? detail.previews[previewIndex - 1] : undefined
  const swipeHandlers = useEpisodeSwipe(previousPreview ? () => setEpisode(previousPreview.episode) : undefined, nextPreview ? () => setEpisode(nextPreview.episode) : undefined)
  return <main className="mobile-watch hongguo-watch">
    <div className="mobile-watch__stage">
      <div className="mobile-watch__player hongguo-watch__player" {...swipeHandlers}>
        {current
          ? <video key={current.url} className="hongguo__video hongguo__video--watch" src={current.url} controls playsInline preload="metadata" />
          : <div className="hongguo-watch__status"><span>{extra.hongguoNoPreview}</span></div>}
        <div className="hongguo-watch__overlay">
          <IconButton name="arrow-left" className="hongguo-watch__button" label={t.action.back} onClick={() => go('/hongguo')} />
        </div>
      </div>
    </div>
    <div className="mobile-watch__body">
      <section className="watch-head">
        <div className="watch-head__row">
          <h1 className="watch-head__title">{detail.title}</h1>
        </div>
        <p className="detail__meta watch-head__meta">
          <span>{extra.hongguoEpisodes.replace('{n}', String(detail.episodes || detail.previews.length))}</span>
          {detail.rating > 0 && <span>{detail.rating.toFixed(1)}</span>}
          {detail.tags.length > 0 && <span>{detail.tags.join(' · ')}</span>}
        </p>
        {detail.intro && <p className="detail__synopsis">{detail.intro}</p>}
        <div className="hongguo__actions">
          <button className="btn btn--primary" onClick={() => { void window.lumi.hongguo?.open(detail.id) }}><Icon name="external" />{extra.hongguoOpenApp}</button>
        </div>
      </section>
      {detail.previews.length > 0 && <section className="section">
        <header className="section__head"><div className="section__title-row"><h2 className="section__title">{extra.hongguoPreviewOnly}</h2></div></header>
        <div className="section__body">
          <p className="hongguo__note">{extra.hongguoPreviewHint}</p>
          <div className="eps fade-in" key={'eps-' + detail.id}>
            {detail.previews.map(entry => <button key={entry.episode} className="ep" aria-current={entry.episode === current?.episode ? 'true' : undefined} data-current={dataAttr(entry.episode === current?.episode)} onClick={() => setEpisode(entry.episode)}>{entry.episode}</button>)}
          </div>
        </div>
      </section>}
      <p className="hongguo__note hongguo-watch__note">{extra.hongguoIntro}</p>
      {detail.previews.length > 0 && <p className="hongguo__note hongguo-watch__note">{extra.hongguoSwipeHint}</p>}
    </div>
  </main>
}

function HongguoMobileDetail({ id }: { id: string }) {
  const { state } = useUser()
  const result = useRemote(() => {
    const api = window.lumi.hongguo
    if (!api) return Promise.reject(new Error(extra.hongguoEmpty))
    return api.detail(id)
  }, [id])
  if (result.error) return <main className="mobile-watch"><ErrorState error={result.error} retry={result.reload} /></main>
  if (!result.data) return <main className="mobile-watch"><SkeletonGrid count={4} /></main>
  const detail = result.data
  const experimental = state.settings.hongguoExperimental === true && typeof window.lumi.hongguo?.episodes === 'function'
  return experimental ? <HongguoMobilePlayer detail={detail} autoNext={state.settings.autoNext} /> : <HongguoMobilePreview detail={detail} />
}

function HongguoDesktopDetail({ id }: { id: string }) {
  const { state } = useUser()
  const result = useRemote(() => {
    const api = window.lumi.hongguo
    if (!api) return Promise.reject(new Error(extra.hongguoEmpty))
    return api.detail(id)
  }, [id])
  const [episode, setEpisode] = useState(1)
  if (result.error) return <main className="page"><ErrorState error={result.error} retry={result.reload} /></main>
  if (!result.data) return <main className="page"><SkeletonGrid count={4} /></main>
  const detail = result.data
  const experimental = state.settings.hongguoExperimental === true && typeof window.lumi.hongguo?.episodes === 'function'
  return <main className="page fade-in">
    <div className="hongguo__head">
      <div className="poster hongguo__poster"><MediaImage src={detail.cover} eager fallback={<span className="card__fallback">{detail.title}</span>} /></div>
      <div className="hongguo__meta">
        <h1 className="page__title">{detail.title}</h1>
        <p className="detail__meta">
          <span>{extra.hongguoEpisodes.replace('{n}', String(detail.episodes || detail.previews.length))}</span>
          {detail.rating > 0 && <span>{detail.rating.toFixed(1)}</span>}
          {detail.tags.length > 0 && <span>{detail.tags.join(' · ')}</span>}
        </p>
        {detail.intro && <p className="detail__synopsis">{detail.intro}</p>}
        <div className="hongguo__actions">
          <button className="btn btn--primary" onClick={() => { void window.lumi.hongguo?.open(detail.id) }}><Icon name="external" />{extra.hongguoOpenApp}</button>
        </div>
      </div>
    </div>
    {experimental
      ? <ExperimentalPlayer detail={detail} autoNext={state.settings.autoNext} />
      : <PreviewPlayer detail={detail} episode={episode} onSelect={setEpisode} />}
  </main>
}

export function HongguoDetailPage({ id }: { id: string }) {
  const mobile = isMobilePlatform(window.lumi?.app.platform)
  useEffect(() => registerBackHandler(() => { go('/hongguo'); return true }), [])
  return mobile ? <HongguoMobileDetail id={id} /> : <HongguoDesktopDetail id={id} />
}
