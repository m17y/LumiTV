import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type Hls from 'hls.js'
import type { LiveCatalogue, LiveSourceView } from '../shared/api'
import { extra } from '../copy.extra'
import { fmt, t } from '../contract/copy'
import { EmptyState, Icon, IconButton, Spinner } from './components'
import { registerBackHandler } from './router'
import { useNotify } from './state'

/**
 * Live TV.
 *
 * A channel list is browsed by group and played straight away — there is no episode, no resume
 * position and no danmu, so it shares the transport with on-demand playback but none of its
 * bookkeeping. The player is kept inside this page rather than on its own route so switching a
 * channel never tears down the list behind it.
 */
export function LivePage() {
  const notify = useNotify()
  const [sources, setSources] = useState<LiveSourceView[] | undefined>(undefined)
  const [catalogue, setCatalogue] = useState<LiveCatalogue | undefined>(undefined)
  const [catalogueError, setCatalogueError] = useState<unknown>(undefined)
  const [loadingCatalogue, setLoadingCatalogue] = useState(false)
  const [group, setGroup] = useState<string>('')
  const [playing, setPlaying] = useState<{ id: string; name: string; line: number; lineCount: number } | undefined>(undefined)
  const [adding, setAdding] = useState(false)
  const [addName, setAddName] = useState('')
  const [addUrl, setAddUrl] = useState('')
  const [busy, setBusy] = useState(false)

  const refreshSources = useCallback(async () => {
    const seeded = await window.lumi.live.refresh().catch(() => window.lumi.live.sources())
    setSources(seeded)
    return seeded
  }, [])

  useEffect(() => {
    let alive = true
    void (async () => {
      const list = await refreshSources()
      if (!alive) return
      const active = list.find(source => source.active)
      if (!active) return
      await openCatalogue(active.id)
    })()
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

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

  // 源列表变了，频道墙必须跟着变：删掉/停用的是当前源时，墙上留着旧频道就是错的信息。
  const changeSources = useCallback(async (pending: Promise<LiveSourceView[]>) => {
    const next = await pending
    setSources(next)
    const active = next.find(source => source.active)
    if (active) await openCatalogue(active.id)
    else { setCatalogue(undefined); setCatalogueError(undefined) }
  }, [openCatalogue])

  const activeSource = sources?.find(source => source.active)
  const channels = useMemo(
    () => (catalogue?.channels ?? []).filter(channel => !group || channel.group === group),
    [catalogue, group],
  )

  useEffect(() => registerBackHandler(() => {
    if (playing) { setPlaying(undefined); return true }
    if (adding) { setAdding(false); return true }
    return false
  }), [playing, adding])

  const play = (id: string, name: string, line = 0, lineCount = 1) => setPlaying({ id, name, line, lineCount })

  const submit = useCallback(async () => {
    if (busy) return
    setBusy(true)
    try {
      const next = await window.lumi.live.add(addName, addUrl)
      setSources(next)
      setAdding(false)
      setAddName('')
      setAddUrl('')
      const added = next.find(source => source.active)
      if (added) await openCatalogue(added.id)
    } catch (error) {
      notify(errorTextOf(error))
    } finally {
      setBusy(false)
    }
  }, [addName, addUrl, busy, notify, openCatalogue])

  if (sources === undefined) {
    return <main className="page" aria-busy="true"><Spinner /></main>
  }

  if (playing) {
    return <LivePlayer
      channel={playing}
      sources={sources}
      onBack={() => setPlaying(undefined)}
    />
  }

  return <main className="page">
    <div className="page__head">
      <h1 className="page__title">{extra.liveTitle}</h1>
      <div className="page__actions">
        {activeSource ? <button type="button" className="btn btn--ghost" disabled={loadingCatalogue} onClick={() => void openCatalogue(activeSource.id, true)}>
          <Icon name="refresh" size="sm" />
          <span>{loadingCatalogue ? extra.liveRefreshing : extra.liveRefresh}</span>
        </button> : null}
        <button type="button" className="btn" onClick={() => setAdding(value => !value)}>
          <Icon name="plus" size="sm" />
          <span>{extra.liveAddSource}</span>
        </button>
      </div>
    </div>

    {adding ? <section className="card live-add">
      <label className="field">
        <span>{extra.liveAddName}</span>
        <input value={addName} onChange={event => setAddName(event.target.value)} placeholder={extra.liveAddName} />
      </label>
      <label className="field">
        <span>{extra.liveSourceLabel}</span>
        <input value={addUrl} onChange={event => setAddUrl(event.target.value)} placeholder={extra.liveAddUrl} inputMode="url" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
      </label>
      <div className="live-add__actions">
        <button type="button" className="btn btn--ghost" onClick={() => setAdding(false)}>{extra.liveAddCancel}</button>
        <button type="button" className="btn" disabled={busy || !addUrl.trim()} onClick={() => void submit()}>{extra.liveAddConfirm}</button>
      </div>
    </section> : null}

    {sources.length ? <LiveSources
      sources={sources}
      onChange={pending => void changeSources(pending).catch(error => notify(errorTextOf(error)))}
      onSelect={async (id) => {
        const next = await window.lumi.live.select(id)
        setSources(next)
        await openCatalogue(id)
      }}
    /> : null}

    {!sources.length ? <EmptyState icon="tv" text={extra.liveEmpty}>
      <p className="muted">{extra.liveEmptyHint}</p>
      <button type="button" className="btn" onClick={() => void refreshSources()}>{extra.liveRefresh}</button>
    </EmptyState> : null}

    {sources.length && catalogueError ? <div className="notice notice--warn" role="alert">
      <span>{errorTextOf(catalogueError)}</span>
      <button type="button" className="btn btn--ghost" onClick={() => activeSource && void openCatalogue(activeSource.id, true)}>{extra.liveRefresh}</button>
    </div> : null}

    {sources.length && loadingCatalogue && !catalogue ? <div className="page__loading"><Spinner /><span>{extra.liveLoading}</span></div> : null}

    {catalogue ? <>
      <nav className="chips" aria-label={extra.liveSourceLabel}>
        {catalogue.groups.map(entry => <button
          key={entry.name}
          type="button"
          className="chip"
          aria-pressed={entry.name === group}
          onClick={() => setGroup(entry.name)}
        >{entry.name} <span className="chip__count">{entry.count}</span></button>)}
      </nav>
      {channels.length ? <div className="live-grid">
        {channels.map(channel => <button
          key={channel.id}
          type="button"
          className="live-card"
          onClick={() => play(channel.id, channel.name, 0, channel.lineCount)}
        >
          <ChannelLogo src={channel.logo} name={channel.name} />
          <span className="live-card__name">{channel.name}</span>
          {channel.lineCount > 1 ? <span className="live-card__lines">{channel.lineCount}</span> : null}
        </button>)}
      </div> : <EmptyState icon="tv" text={extra.liveNoChannel} />}
    </> : null}
  </main>
}

/**
 * A logo with the channel's first character underneath it.
 *
 * The character is always laid out; the picture is drawn over it. A logo that never arrives —
 * which is common, since these come from hosts nobody maintains — leaves the character showing
 * instead of an empty tile.
 */
function ChannelLogo({ src, name }: { src: string; name: string }) {
  const [broken, setBroken] = useState(false)
  useEffect(() => setBroken(false), [src])
  return <span className="live-card__logo">
    <span className="live-card__initial" aria-hidden="true">{name.slice(0, 1)}</span>
    {src && !broken ? <img className="live-card__img" src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(true)} /> : null}
  </span>
}

function LiveSources({ sources, onChange, onSelect }: {
  sources: LiveSourceView[]
  onChange(pending: Promise<LiveSourceView[]>): void
  onSelect(id: string): Promise<void>
}) {
  const [confirming, setConfirming] = useState<string | undefined>(undefined)
  return <section className="live-sources">
    {sources.map(source => <div key={source.id} className="live-source" data-active={source.active ? '' : undefined}>
      <button type="button" className="live-source__pick" onClick={() => void onSelect(source.id)}>
        <span className="live-source__name">{source.name}</span>
        {source.builtin ? <span className="tag">{extra.liveBuiltinTag}</span> : null}
        <span className="muted">{fmt(extra.liveChannelCount, { n: source.channelCount })}</span>
      </button>
      <div className="live-source__actions">
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => {
          onChange(window.lumi.live.setEnabled(source.id, !source.enabled))
        }}>{source.enabled ? extra.liveDisable : extra.liveEnable}</button>
        <button type="button" className="btn btn--ghost btn--sm" data-danger={confirming === source.id ? '' : undefined} onClick={() => {
          if (confirming !== source.id) { setConfirming(source.id); return }
          setConfirming(undefined)
          onChange(window.lumi.live.remove(source.id))
        }}>{confirming === source.id ? extra.liveRemoveConfirm : extra.liveRemove}</button>
      </div>
    </div>)}
  </section>
}

function LivePlayer({ channel, sources, onBack }: {
  channel: { id: string; name: string; line: number; lineCount: number }
  sources: LiveSourceView[]
  onBack(): void
}) {
  const video = useRef<HTMLVideoElement | null>(null)
  const [waiting, setWaiting] = useState(true)
  const [failed, setFailed] = useState<string | undefined>(undefined)
  const [attempt, setAttempt] = useState(0)
  const [hops, setHops] = useState(0)

  // Every address worth trying, in order: this channel's lines, then the same channel name in
  // the other enabled sources. A list usually dies line by line — half of them refusing is
  // normal — so hopping is what makes the difference between a picture and a black screen.
  const candidates = useMemo(
    () => ({ channel, sources, start: channel.line }),
    [channel, sources],
  )
  const tried = useRef<string[]>([])

  useEffect(() => {
    const element = video.current
    if (!element) return
    let disposed = false
    let instance: Hls | undefined
    tried.current = []
    setWaiting(true)
    setFailed(undefined)

    const nextCandidate = async (): Promise<{ url: string; key: string } | null> => {
      const candidate = await pickCandidate(candidates, tried.current)
      if (!candidate) return null
      tried.current.push(candidate.key)
      const stream = await window.lumi.live.stream(candidate.channelId, candidate.line, candidate.sourceId)
      return { url: stream.url, key: candidate.key }
    }

    const attach = async (url: string) => {
      const nativeHls = element.canPlayType('application/vnd.apple.mpegurl') !== ''
      instance?.destroy()
      instance = undefined
      if (!nativeHls) {
        const Hls = (await import('hls.js')).default
        if (disposed) return
        const live = new Hls({
          enableWorker: true,
          // Watched from the edge of the broadcast: a deep buffer only adds delay.
          maxBufferLength: 24,
          maxMaxBufferLength: 48,
          backBufferLength: 10,
          manifestLoadPolicy: { default: { maxTimeToFirstByteMs: 8_000, maxLoadTimeMs: 15_000, timeoutRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 }, errorRetry: { maxNumRetry: 1, retryDelayMs: 300, maxRetryDelayMs: 2_000 } } },
          fragLoadPolicy: { default: { maxTimeToFirstByteMs: 10_000, maxLoadTimeMs: 30_000, timeoutRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 }, errorRetry: { maxNumRetry: 2, retryDelayMs: 500, maxRetryDelayMs: 5_000 } } },
        })
        instance = live
        live.on(Hls.Events.ERROR, (_event, error) => {
          if (!error.fatal || disposed) return
          void playFrom()
        })
        live.loadSource(url)
        live.attachMedia(element)
      } else {
        element.src = url
        element.addEventListener('error', () => { if (!disposed) void playFrom() }, { once: true })
      }
      await element.play().catch(() => { /* Autoplay may be refused until the viewer taps. */ })
      setWaiting(false)
    }

    let current: string | null = null
    // A line that carries sound but no picture shows a black rectangle. It is kept aside: once
    // every line has been tried, a channel you can hear beats an error message.
    let audioOnly: string | null = null
    let huntForPicture = false

    const playFrom = async () => {
      try {
        let picked = await nextCandidate()
        if (disposed) return
        if (!picked) {
          if (audioOnly) { picked = { url: audioOnly, key: 'audio-only' }; huntForPicture = false }
          else { setFailed(extra.livePlayFailed); setWaiting(false); return }
        }
        setHops(tried.current.length - 1)
        current = picked.url
        await attach(picked.url)
      } catch {
        if (!disposed) void playFrom().catch(() => setFailed(extra.livePlayFailed))
      }
    }

    void playFrom()
    const guards = [3_000, 9_000, 16_000, 24_000].map(delay => setTimeout(() => {
      if (disposed) return
      if (element.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) void playFrom()
    }, delay))
    const audioGuard = setTimeout(() => {
      if (disposed || huntForPicture) return
      if (element.readyState >= 2 && element.videoWidth === 0 && current) {
        audioOnly = current
        huntForPicture = true
        void playFrom()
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

  return <main className="player live-player" data-waiting={waiting ? '' : undefined}>
    <div className="live-player__shade" aria-hidden="true" />
    <header className="player__top">
      <IconButton name="arrow-left" className="icon-btn--lg" label={t.action.back} onClick={onBack} />
      <div className="player__title">{channel.name}</div>
      {hops > 0 ? <span className="muted live-player__hop">{extra.liveLine} {hops + 1}</span> : null}
    </header>
    {failed ? <div className="player__error" role="alert">
      <p>{failed}</p>
      <div className="player__error-actions">
        <button type="button" className="btn" onClick={() => setAttempt(value => value + 1)}>{extra.liveRetry}</button>
        <button type="button" className="btn btn--ghost" onClick={onBack}>{extra.liveBackToList}</button>
      </div>
    </div> : null}
    {waiting && !failed ? <div className="player__center"><span className="spinner" role="status" aria-label={extra.liveLoading} /></div> : null}
    <video ref={video} className="player__video" playsInline controls autoPlay />
  </main>
}

type Candidate = { sourceId: string; channelId: string; line: number; key: string }

/**
 * The next address to try. This channel's own lines come first because they are already known;
 * another source is consulted only once, for the same channel name, and only when it is enabled.
 */
async function pickCandidate(
  context: { channel: { id: string; name: string; line: number; lineCount: number }; sources: LiveSourceView[]; start: number },
  tried: string[],
): Promise<Candidate | null> {
  const { channel, sources } = context
  for (let index = 0; index < channel.lineCount; index++) {
    const line = (context.start + index) % channel.lineCount
    const key = channel.id + ':' + line
    if (tried.includes(key)) continue
    return { sourceId: '', channelId: channel.id, line, key }
  }
  for (const source of sources) {
    if (!source.enabled || source.active) continue
    const catalogue = await window.lumi.live.catalogue(source.id).catch(() => null)
    const twin = catalogue?.channels.find(entry => entry.name === channel.name)
    if (!twin) continue
    for (let line = 0; line < twin.lineCount; line++) {
      const key = source.id + ':' + twin.id + ':' + line
      if (tried.includes(key)) continue
      return { sourceId: source.id, channelId: twin.id, line, key }
    }
  }
  return null
}

function errorTextOf(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  return message || extra.livePlayFailed
}
