import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Dialog } from '@base-ui/react/dialog'
import type { CastDevice, CastMedia, CastSession, MobileCast } from '../shared/api'
import { t, fmt } from '../contract/copy'
import { extra } from '../copy.extra'
import { Icon } from './components'
import { registerBackHandler } from './router'

type Dlna = Extract<MobileCast, { kind: 'dlna' }>
type AirPlay = Extract<MobileCast, { kind: 'airplay' }>
type AirPlayVideo = HTMLVideoElement & {
  webkitShowPlaybackTargetPicker?: () => void
  webkitCurrentPlaybackTargetIsWireless?: boolean
}
type CastingProps = { media: CastMedia; video: RefObject<HTMLVideoElement | null>; enabled: boolean }

function CastDialog({ open, onOpenChange, busy, enabled, active, children }: {
  open: boolean; onOpenChange(value: boolean): void; busy?: boolean; enabled: boolean; active?: boolean; children: ReactNode
}) {
  useEffect(() => {
    if (!open) return
    return registerBackHandler(() => {
      if (!busy) onOpenChange(false)
      return true
    })
  }, [open, busy, onOpenChange])

  return <Dialog.Root open={open} onOpenChange={value => { if (!busy) onOpenChange(value) }}>
    <Dialog.Trigger className="icon-btn icon-btn--lg player__cast" aria-label={extra.cast} disabled={!enabled} data-active={active ? '' : undefined}>
      <Icon name="cast" /><span className="player__cast-label">{extra.cast}</span>
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Backdrop className="dialog-backdrop" />
      <Dialog.Viewport className="dialog-viewport">
        <Dialog.Popup className="dialog cast-dialog">
          <div className="cast-dialog__heading">
            <Dialog.Title className="dialog__title">{extra.cast}</Dialog.Title>
            <Dialog.Close className="icon-btn" disabled={busy} aria-label={t.action.close}><Icon name="close" /></Dialog.Close>
          </div>
          {children}
        </Dialog.Popup>
      </Dialog.Viewport>
    </Dialog.Portal>
  </Dialog.Root>
}

export function DlnaCasting({ bridge, media, video, title, enabled, notify, onConnecting, onStart, onPosition, onEnd }: CastingProps & {
  bridge: Dlna; title: string; notify(message: string): void; onConnecting(value: boolean): void
  onStart(session: CastSession): void; onPosition(position: number): void; onEnd(position: number): void
}) {
  const [open, setOpen] = useState(false)
  const [operation, setOperation] = useState<'discover' | 'start' | 'control'>()
  const [devices, setDevices] = useState<CastDevice[]>([])
  const [session, setSession] = useState<CastSession>()
  const [failure, setFailure] = useState('')
  const active = useRef<CastSession>(undefined)
  const mounted = useRef(false)
  const callbacks = useRef({ onConnecting, onStart, onPosition, onEnd, notify })
  callbacks.current = { onConnecting, onStart, onPosition, onEnd, notify }

  useEffect(() => {
    mounted.current = true
    const stop = () => {
      const current = active.current
      active.current = undefined
      if (current) void bridge.control(current.id, 'stop').catch(() => {})
    }
    window.addEventListener('pagehide', stop)
    return () => {
      mounted.current = false
      window.removeEventListener('pagehide', stop)
      if (active.current) callbacks.current.onEnd(active.current.position)
      stop()
      callbacks.current.onConnecting(false)
    }
  }, [bridge])

  const finish = (remote: CastSession) => {
    active.current = undefined
    setSession(undefined)
    setOpen(false)
    callbacks.current.onEnd(remote.position)
  }

  useEffect(() => {
    if (!session?.id || operation === 'control') return
    let live = true
    let failures = 0
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      const update = await bridge.control(session.id, 'status').catch(() => undefined)
      if (!live || active.current?.id !== session.id) return
      failures = update ? 0 : failures + 1
      if (update?.stopped || failures >= 2) {
        if (!update) void bridge.control(session.id, 'stop').catch(() => {})
        finish(update ?? active.current)
        callbacks.current.notify(extra.castEnded)
        return
      }
      if (update) {
        active.current = update
        callbacks.current.onPosition(update.position)
        setSession(update)
      }
      timer = setTimeout(() => void poll(), 3500)
    }
    timer = setTimeout(() => void poll(), 3500)
    return () => { live = false; clearTimeout(timer) }
  }, [bridge, session?.id, operation])

  const discover = async () => {
    setOperation('discover')
    setFailure('')
    setDevices([])
    try {
      const found = await bridge.discover()
      if (mounted.current) setDevices(found)
    } catch {
      if (mounted.current) setFailure(extra.castFailed)
    } finally {
      if (mounted.current) setOperation(undefined)
    }
  }

  const connect = async (deviceId: string) => {
    if (operation || !enabled) return
    setOperation('start')
    setFailure('')
    const position = video.current?.currentTime ?? 0
    callbacks.current.onConnecting(true)
    try {
      const remote = await bridge.start({ url: media.url, format: media.format, deviceId, title, position })
      if (!mounted.current) {
        await bridge.control(remote.id, 'stop').catch(() => {})
        return
      }
      active.current = remote
      setSession(remote)
      callbacks.current.onStart(remote)
      if (remote.resumed === false) callbacks.current.notify(extra.castFromStart)
      setOpen(false)
    } catch {
      if (mounted.current) setFailure(extra.castFailed)
    } finally {
      if (mounted.current) {
        callbacks.current.onConnecting(false)
        setOperation(undefined)
      }
    }
  }

  const control = async (action: 'play' | 'pause' | 'stop') => {
    if (!session || operation) return
    setOperation('control')
    setFailure('')
    try {
      const remote = await bridge.control(session.id, action)
      if (!mounted.current) return
      if (remote.stopped) finish(remote)
      else {
        active.current = remote
        setSession(remote)
      }
    } catch {
      if (mounted.current) setFailure(extra.castControlFailed)
    } finally {
      if (mounted.current) setOperation(undefined)
    }
  }

  return <CastDialog open={open} enabled={enabled || Boolean(session)} active={Boolean(session)} busy={operation === 'start' || operation === 'control'} onOpenChange={value => {
    setOpen(value)
    if (value && !session && !operation) void discover()
  }}>
    {session ? <>
      <Dialog.Description className="dialog__desc">{fmt(extra.castPlayingOn, { name: session.name })}</Dialog.Description>
      <div className="dialog__actions">
        <button className="btn" type="button" disabled={Boolean(operation)} onClick={() => void control(session.paused ? 'play' : 'pause')}>{session.paused ? t.player.play : t.player.pause}</button>
        <button className="btn btn--primary" type="button" disabled={Boolean(operation)} onClick={() => void control('stop')}>{extra.castStop}</button>
      </div>
    </> : <>
      <Dialog.Description className="dialog__desc">{extra.castNetwork}</Dialog.Description>
      {operation === 'discover' && <p className="dialog__desc" role="status">{extra.castSearching}</p>}
      {operation === 'start' && <p className="dialog__desc" role="status">{extra.castConnecting}</p>}
      {!operation && !failure && !devices.length && <p className="dialog__desc" role="status">{extra.castNoDevices}</p>}
      {devices.length > 0 && <div className="cast-dialog__devices">{devices.map(device => <button key={device.id} className="btn" type="button" disabled={Boolean(operation) || !enabled} onClick={() => void connect(device.id)}><Icon name="tv" /><span>{device.name}</span></button>)}</div>}
      <div className="dialog__actions"><button className="btn" type="button" disabled={Boolean(operation)} onClick={() => void discover()}>{extra.castScanAgain}</button></div>
    </>}
    {failure && <p className="dialog__desc" role="alert">{failure}</p>}
  </CastDialog>
}

export function AirPlayCasting({ bridge, media, video, enabled, onUrl, readyUrl }: CastingProps & {
  bridge: AirPlay; onUrl(source: string, url?: string): void; readyUrl?: string | null
}) {
  const [open, setOpen] = useState(false)
  const [working, setWorking] = useState(false)
  const [wireless, setWireless] = useState(false)
  const [failed, setFailed] = useState(false)
  const pending = useRef(false)
  const relay = useRef<{ id: string; url: string }>(undefined)
  const pickerTimeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const mounted = useRef(false)
  const setUrl = useRef(onUrl)
  setUrl.current = onUrl

  const stop = useCallback(() => {
    clearTimeout(pickerTimeout.current)
    const current = relay.current
    relay.current = undefined
    if (current) {
      setUrl.current(media.url)
      void bridge.stop(current.id).catch(() => {})
    }
  }, [bridge, media.url])

  useEffect(() => {
    mounted.current = true
    const element = video.current as AirPlayVideo | null
    let wasWireless = Boolean(element?.webkitCurrentPlaybackTargetIsWireless)
    const update = () => {
      const active = Boolean(element?.webkitCurrentPlaybackTargetIsWireless)
      setWireless(active)
      if (active) clearTimeout(pickerTimeout.current)
      if (wasWireless && !active) stop()
      wasWireless = active
    }
    element?.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', update)
    window.addEventListener('pagehide', stop)
    return () => {
      mounted.current = false
      window.removeEventListener('pagehide', stop)
      element?.removeEventListener('webkitcurrentplaybacktargetiswirelesschanged', update)
      stop()
    }
  }, [video, stop])

  useEffect(() => {
    if (readyUrl === null && relay.current) {
      stop()
      setFailed(true)
    }
  }, [readyUrl, stop])

  const prepare = async () => {
    if (pending.current || relay.current) return
    pending.current = true
    setWorking(true)
    setFailed(false)
    try {
      const next = await bridge.prepare({ url: media.url, format: media.format })
      if (!mounted.current) {
        await bridge.stop(next.id).catch(() => {})
        return
      }
      relay.current = next
      setUrl.current(media.url, next.url)
    } catch {
      if (mounted.current) setFailed(true)
    } finally {
      pending.current = false
      if (mounted.current) setWorking(false)
    }
  }

  const select = () => {
    const element = video.current as AirPlayVideo | null
    if (!element?.webkitShowPlaybackTargetPicker) { setFailed(true); return }
    try {
      element.webkitShowPlaybackTargetPicker()
      setOpen(false)
      clearTimeout(pickerTimeout.current)
      if (!element.webkitCurrentPlaybackTargetIsWireless) {
        pickerTimeout.current = setTimeout(() => {
          if (!element.webkitCurrentPlaybackTargetIsWireless) stop()
        }, 120_000)
      }
    } catch { setFailed(true) }
  }

  const preparing = working || Boolean(relay.current && readyUrl !== relay.current.url && !failed)
  if (!(video.current as AirPlayVideo | null)?.webkitShowPlaybackTargetPicker) return null
  return <CastDialog open={open} enabled={enabled || wireless || Boolean(relay.current)} active={wireless} onOpenChange={value => {
    setOpen(value)
    if (value) {
      clearTimeout(pickerTimeout.current)
      if (!relay.current) void prepare()
    } else if (!wireless) stop()
  }} busy={working}>
    <Dialog.Description className="dialog__desc">{failed ? extra.castAirPlayFailed : extra.castNetwork}</Dialog.Description>
    {preparing && <p className="dialog__desc" role="status">{extra.castAirPlayPreparing}</p>}
    <div className="dialog__actions">
      {failed && !relay.current ? <button className="btn" type="button" onClick={() => void prepare()}>{t.action.retry}</button>
        : <button className="btn btn--primary" type="button" disabled={working || !relay.current || readyUrl !== relay.current.url} onClick={select}>{extra.castAirPlay}</button>}
    </div>
  </CastDialog>
}
