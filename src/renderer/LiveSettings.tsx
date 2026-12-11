import { Dialog } from '@base-ui/react/dialog'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { LiveSourceView } from '../shared/api'
import { fmt, t } from '../contract/copy'
import { extra } from '../copy.extra'
import { Icon, Spinner } from './components'
import { errorText } from './state'

/**
 * Live sources, configured where every other source is configured: Settings.
 *
 * The live page is for watching. Adding a list, switching one off or deleting it is setup, and
 * setup sitting above the channel wall made the wall look like a form. Keeping it here also means
 * the same dialog shape as the route list, so a viewer who has seen one has seen both.
 */
export function LiveSettings() {
  const [open, setOpen] = useState(false)
  const [sources, setSources] = useState<LiveSourceView[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [adding, setAdding] = useState(false)
  const [addName, setAddName] = useState('')
  const [addUrl, setAddUrl] = useState('')
  const [confirming, setConfirming] = useState<string | undefined>(undefined)
  const heading = useRef<HTMLHeadingElement>(null)

  const load = useCallback(async (refresh = false) => {
    setLoading(true)
    setError('')
    try {
      setSources(refresh ? await window.lumi.live.refresh() : await window.lumi.live.sources())
    } catch (problem) {
      setError(errorText(problem))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    void load()
  }, [open, load])

  useEffect(() => {
    if (open) heading.current?.focus({ preventScroll: true })
  }, [open])

  const change = async (operation: Promise<LiveSourceView[]>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      setSources(await operation)
    } catch (problem) {
      setError(errorText(problem))
    } finally {
      setBusy(false)
    }
  }

  const submit = async () => {
    if (busy || !addUrl.trim()) return
    setBusy(true)
    setError('')
    try {
      setSources(await window.lumi.live.add(addName, addUrl))
      setAdding(false)
      setAddName('')
      setAddUrl('')
    } catch (problem) {
      setError(errorText(problem))
    } finally {
      setBusy(false)
    }
  }

  return <Dialog.Root open={open} onOpenChange={next => {
    if (busy) return
    setOpen(next)
    if (!next) { setAdding(false); setConfirming(undefined); setError('') }
  }}>
    <div className="setrow">
      <div className="setrow__info">
        <span className="setrow__label">{extra.liveSourcesTitle}</span>
        <span className="setrow__hint">{extra.liveSourcesHint}</span>
      </div>
      <div className="setrow__side">
        {/* 屏幕上写「管理」就够了（这一行本来就是直播源），但无障碍名字得和线路那行分开，
            否则同一页出现两个同名按钮，读屏和测试都没法指认。 */}
        <Dialog.Trigger className="btn btn--sm" aria-label={extra.liveSourcesManageLabel}>{extra.liveSourcesManage}</Dialog.Trigger>
      </div>
    </div>
    <Dialog.Portal>
      <Dialog.Backdrop className="dialog-backdrop" />
      <Dialog.Viewport className="dialog-viewport route-settings__viewport">
        <Dialog.Popup className="dialog route-settings__dialog" initialFocus={heading}>
          <header className="route-settings__header">
            <Dialog.Title className="dialog__title" ref={heading} tabIndex={-1}>{extra.liveSourcesTitle}</Dialog.Title>
            <button type="button" className="btn btn--sm btn--ghost" disabled={loading || busy}
              onClick={() => void load(true)}><Icon name="refresh" size="sm" />{extra.liveRefresh}</button>
            <Dialog.Close className="icon-btn icon-btn--sm" aria-label={t.action.close} disabled={busy}><Icon name="close" /></Dialog.Close>
          </header>
          <div className="route-settings__body live-settings__body">
            {loading && <div className="page__loading"><Spinner /><span>{extra.liveLoading}</span></div>}
            {!loading && !sources.length && <p className="setrow__value">{extra.liveEmptyHint}</p>}
            {sources.length > 0 && <section className="live-sources">
              {sources.map(source => <div key={source.id} className="live-source" data-active={source.active ? '' : undefined}>
                <button type="button" className="live-source__pick" disabled={busy} onClick={() => void change(window.lumi.live.select(source.id))}>
                  <span className="live-source__name">{source.name}</span>
                  {source.builtin ? <span className="tag">{extra.liveBuiltinTag}</span> : null}
                  {source.active ? <span className="tag">{extra.liveSourceCurrent}</span> : null}
                  <span className="muted">{fmt(extra.liveChannelCount, { n: source.channelCount })}</span>
                </button>
                <div className="live-source__actions">
                  {source.active ? null : <button type="button" className="btn btn--ghost btn--sm" disabled={busy}
                    onClick={() => void change(window.lumi.live.select(source.id))}>{extra.liveSetCurrent}</button>}
                  <button type="button" className="btn btn--ghost btn--sm" disabled={busy}
                    onClick={() => void change(window.lumi.live.setEnabled(source.id, !source.enabled))}>{source.enabled ? extra.liveDisable : extra.liveEnable}</button>
                  <button type="button" className="btn btn--ghost btn--sm" data-danger={confirming === source.id ? '' : undefined} disabled={busy}
                    onClick={() => {
                      if (confirming !== source.id) { setConfirming(source.id); return }
                      setConfirming(undefined)
                      void change(window.lumi.live.remove(source.id))
                    }}>{confirming === source.id ? extra.liveRemoveConfirm : extra.liveRemove}</button>
                </div>
              </div>)}
            </section>}
            {adding ? <section className="live-add">
              <label className="field">
                <span>{extra.liveAddName}</span>
                <input value={addName} onChange={event => setAddName(event.target.value)} placeholder={extra.liveAddName} />
              </label>
              <label className="field">
                <span>{extra.liveSourceLabel}</span>
                <input value={addUrl} onChange={event => setAddUrl(event.target.value)} placeholder={extra.liveAddUrl} inputMode="url" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
              </label>
              <div className="live-add__actions">
                <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => { setAdding(false); setAddName(''); setAddUrl('') }}>{extra.liveAddCancel}</button>
                <button type="button" className="btn btn--primary" disabled={busy || !addUrl.trim()} onClick={() => void submit()}>{extra.liveAddConfirm}</button>
              </div>
            </section> : <div className="dialog__actions live-settings__actions">
              <button type="button" className="btn" disabled={busy} onClick={() => setAdding(true)}><Icon name="plus" size="sm" />{extra.liveAddSource}</button>
            </div>}
            <div role="alert">{error && <p className="route-settings__feedback route-settings__feedback--error">{error}</p>}</div>
          </div>
        </Dialog.Popup>
      </Dialog.Viewport>
    </Dialog.Portal>
  </Dialog.Root>
}
