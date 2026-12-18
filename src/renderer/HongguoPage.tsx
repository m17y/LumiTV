import { useCallback, useEffect, useState } from 'react'
import type { HongguoDetail, HongguoList, HongguoSeries } from '../shared/api'
import { HONGGUO_KINDS } from '../shared/hongguo'
import { extra } from '../copy.extra'
import { dataAttr, EmptyState, ErrorState, Icon, MediaImage, SkeletonGrid, Spinner, Tabs } from './components'
import { go, registerBackHandler } from './router'
import { useRemote } from './state'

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
    <p className="hongguo__note">{extra.hongguoIntro}</p>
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

export function HongguoDetailPage({ id }: { id: string }) {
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
    <PreviewPlayer detail={detail} episode={episode} onSelect={setEpisode} />
  </main>
}
