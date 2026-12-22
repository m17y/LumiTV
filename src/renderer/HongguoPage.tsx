import { useCallback, useEffect, useRef, useState } from 'react'
import type { HongguoDetail, HongguoEpisode, HongguoList, HongguoPlayback, HongguoSeries } from '../shared/api'
import { HONGGUO_KINDS } from '../shared/hongguo'
import { t } from '../contract/copy'
import { extra } from '../copy.extra'
import { dataAttr, EmptyState, EpisodeRangeBar, ErrorState, Icon, IconButton, MediaImage, pagedEpisodeRanges, SkeletonGrid, Spinner, Tabs } from './components'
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
  return <main className="page">
    <header className="page__head">
      <h1 className="page__title">{extra.navHongguo}</h1>
      <div className="page__tools">
        <Tabs variant="plain" value={kind} items={HONGGUO_KINDS.map(entry => ({ value: entry.key, label: KIND_LABELS[entry.key] ?? entry.name }))} onChange={value => go('/hongguo?kind=' + value, { replace: true })} />
      </div>
    </header>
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

/** 桌面端实验：签名取流 + 本地解密的全集播放器。只有设置里打开开关、又有桌面桥时才出现。 */
function ExperimentalPlayer({ detail, autoNext }: { detail: HongguoDetail; autoNext: boolean }) {
  const api = window.lumi.hongguo
  const [episodes, setEpisodes] = useState<HongguoEpisode[]>()
  const [error, setError] = useState<unknown>(null)
  const [revision, setRevision] = useState(0)
  const [current, setCurrent] = useState(1)
  const [rangeFrom, setRangeFrom] = useState(1)
  const [playback, setPlayback] = useState<HongguoPlayback>()
  const [preparing, setPreparing] = useState(false)
  const [playError, setPlayError] = useState<unknown>(null)
  const [expanded, setExpanded] = useState(false)
  const expandedRef = useRef(false)
  const notify = useNotify()
  const ticket = useRef(0)
  expandedRef.current = expanded

  // 全屏走窗口级全屏（和主播放器同一套），不走 <video> 的原生全屏：
  // 主进程把权限请求一律拒了，原生那个按钮点了没反应。
  useEffect(() => {
    const remove = window.lumi.window.subscribe(value => setExpanded(value.fullscreen))
    void window.lumi.window.getState().then(value => setExpanded(value.fullscreen)).catch(() => {})
    return remove
  }, [])

  useEffect(() => () => {
    if (expandedRef.current) void window.lumi.window.fullscreen(false).catch(() => {})
  }, [])

  const setFullscreen = useCallback((value: boolean) => {
    void window.lumi.window.fullscreen(value).catch(problem => notify(errorText(problem)))
  }, [notify])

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
      if (key === 'f') { event.preventDefault(); setFullscreen(!expandedRef.current) }
      else if (key === 'Escape' && expandedRef.current) { event.preventDefault(); setFullscreen(false) }
    }
    document.addEventListener('keydown', keyboard)
    return () => document.removeEventListener('keydown', keyboard)
  }, [setFullscreen])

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

  if (error) return <section className="section"><header className="section__head"><div className="section__title-row"><h2 className="section__title">{extra.hongguoExperimentalEpisodes}</h2></div></header><ErrorState error={error} retry={() => setRevision(value => value + 1)} /></section>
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

export function HongguoDetailPage({ id }: { id: string }) {
  const { state } = useUser()
  const result = useRemote(() => {
    const api = window.lumi.hongguo
    if (!api) return Promise.reject(new Error(extra.hongguoEmpty))
    return api.detail(id)
  }, [id])
  const [episode, setEpisode] = useState(1)
  useEffect(() => registerBackHandler(() => { go('/hongguo'); return true }), [])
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
