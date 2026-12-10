import { Dialog } from '@base-ui/react/dialog'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { fmt, t } from '../contract/copy'
import { extra } from '../copy.extra'
import { MAX_ROUTE_BYTES, MAX_ROUTE_NAME, type CustomRoutesSnapshot } from '../shared/custom-routes'
import { ErrorState, Icon, Spinner } from './components'
import { registerBackHandler } from './router'
import { errorText, useRemote } from './state'

type RouteView =
  | { kind: 'list' | 'builtIn' | 'add' }
  | { kind: 'detail' | 'edit' | 'remove' | 'plugins'; id: string }

const titles = {
  list: extra.routeManageTitle,
  builtIn: extra.customRouteBuiltIn,
  detail: extra.customRouteDetail,
  add: extra.customRouteAddTitle,
  edit: extra.customRouteEditTitle,
  remove: extra.customRouteRemove,
  plugins: extra.tvBoxPlugins,
}

export function RouteSettings() {
  const routes = window.panda.routes
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<RouteView>({ kind: 'list' })
  const [updated, setUpdated] = useState<CustomRoutesSnapshot>()
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const heading = useRef<HTMLHeadingElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const initial = useRemote(() => routes.get(), [])
  const snapshot = updated ?? initial.data
  const selected = 'id' in view ? snapshot?.routes.find(route => route.id === view.id) : undefined
  const configId = view.kind === 'detail' || view.kind === 'edit' ? view.id : undefined
  const config = useRemote(() => configId ? routes.config(configId) : Promise.resolve(''), [configId], false, configId ?? '')

  const navigate = (next: RouteView) => {
    setError('')
    setView(next)
  }
  const back = () => {
    if (view.kind === 'edit' || view.kind === 'remove' || view.kind === 'plugins') navigate({ kind: 'detail', id: view.id })
    else if (view.kind === 'list') setOpen(false)
    else navigate({ kind: 'list' })
  }

  useEffect(() => {
    if (!open) return
    return registerBackHandler(() => {
      if (!status) back()
      return true
    })
  }, [open, view, status])

  useEffect(() => {
    if (!open) return
    if (body.current) body.current.scrollTop = 0
    heading.current?.focus({ preventScroll: true })
  }, [open, view.kind])

  const change = async (operation: () => Promise<CustomRoutesSnapshot>, next?: RouteView, message: string = extra.customRouteWorking) => {
    if (status) return
    setError('')
    setStatus(message)
    try {
      setUpdated(await operation())
      if (next) {
        if (next.kind === 'detail') config.reload()
        navigate(next)
      }
    } catch (problem) {
      setError(errorText(problem))
    } finally {
      setStatus('')
    }
  }

  const busy = Boolean(status)
  const routeRow = (id: string | null, name: string, enabled: boolean) => (
    <div className="setrow" key={id ?? 'built-in'}>
      <span className="setrow__label route-settings__name">{name}</span>
      <div className="route-settings__actions">
        <button type="button" className="btn btn--sm btn--ghost" aria-label={fmt(extra.customRouteViewNamed, { name })} disabled={busy}
          onClick={() => navigate(id === null ? { kind: 'builtIn' } : { kind: 'detail', id })}>{extra.customRouteView}</button>
        <button type="button" className="btn btn--sm" disabled={busy}
          aria-label={fmt(enabled ? extra.customRouteDisableNamed : extra.customRouteEnableNamed, { name })}
          onClick={() => void change(() => routes.setEnabled(id, !enabled))}>
          {enabled ? extra.customRouteDisable : extra.customRouteEnable}
        </button>
      </div>
    </div>
  )
  const feedback = <>
    {status && <p className="route-settings__feedback setrow__value" role="status">{status}</p>}
    {error && <p className="route-settings__feedback route-settings__feedback--error" role="alert">{error}</p>}
  </>

  return <Dialog.Root open={open} onOpenChange={(next, details) => {
    if (busy) { details.cancel(); return }
    if (!next && details.reason === 'escape-key' && view.kind !== 'list') {
      details.cancel()
      back()
      return
    }
    if (next) navigate({ kind: 'list' })
    setOpen(next)
  }} disablePointerDismissal>
    <div className="setrow">
      <span className="setrow__label">{extra.line}</span>
      <Dialog.Trigger className="btn btn--sm">{extra.routeManage}</Dialog.Trigger>
    </div>
    <Dialog.Portal>
      <Dialog.Backdrop className="dialog-backdrop" />
      <Dialog.Viewport className="dialog-viewport route-settings__viewport">
        <Dialog.Popup className="dialog route-settings__dialog" initialFocus={heading}>
          <header className="route-settings__header">
            {view.kind !== 'list' && <button type="button" className="icon-btn icon-btn--sm" aria-label={t.action.back} disabled={busy}
              onClick={back}><Icon name="arrow-left" /></button>}
            <Dialog.Title className="dialog__title" ref={heading} tabIndex={-1}>{titles[view.kind]}</Dialog.Title>
            {view.kind === 'list' && <button type="button" className="btn btn--sm btn--primary" disabled={!snapshot || busy}
              onClick={() => navigate({ kind: 'add' })}><Icon name="plus" size="sm" />{extra.customRouteAdd}</button>}
            <Dialog.Close className="icon-btn icon-btn--sm" aria-label={t.action.close} disabled={busy}><Icon name="close" /></Dialog.Close>
          </header>
          <div className="route-settings__body" ref={body}>
            {view.kind === 'list' && <>
              {initial.loading && <Spinner />}
              {Boolean(initial.error) && <ErrorState error={initial.error} retry={initial.reload} />}
              {snapshot && <>
                {routeRow(null, extra.customRouteBuiltIn, snapshot.builtInEnabled)}
                {snapshot.routes.map(route => routeRow(route.id, route.name, route.enabled))}
              </>}
              {feedback}
            </>}
            {view.kind === 'builtIn' && <BuiltInSources />}
            {view.kind === 'detail' && selected && <div className="route-settings__form">
              <h3 className="route-settings__name">{selected.name}</h3>
              {config.loading && <Spinner />}
              {Boolean(config.error) && <ErrorState error={config.error} retry={config.reload} />}
              {!config.loading && config.data !== undefined && <label>{extra.customRouteConfig}
                <textarea className="route-settings__input" value={config.data} readOnly rows={4} spellCheck={false} />
              </label>}
              {selected.children.length > 0 && <label>{extra.customRouteChildLabel}
                <select className="route-settings__input" value={selected.childUrl ?? ''} disabled={busy}
                  onChange={event => {
                    const url = event.target.value
                    void change(() => routes.selectChild(selected.id, url))
                  }}>
                  <option value="" disabled>{extra.customRouteChild}</option>
                  {selected.children.map(child => <option value={child.url} key={child.url}>{child.name}</option>)}
                </select>
              </label>}
              {feedback}
              <div className="dialog__actions route-settings__detail-actions">
                {routes.plugins && <button type="button" className="btn btn--ghost" disabled={busy}
                  onClick={() => navigate({ kind: 'plugins', id: selected.id })}>{extra.tvBoxPlugins}</button>}
                <button type="button" className="btn btn--ghost route-settings__delete" disabled={busy}
                  onClick={() => navigate({ kind: 'remove', id: selected.id })}>{extra.customRouteRemoveShort}</button>
                <button type="button" className="btn btn--primary" disabled={busy || config.loading || config.data === undefined}
                  onClick={() => navigate({ kind: 'edit', id: selected.id })}>{extra.customRouteEdit}</button>
              </div>
            </div>}
            {view.kind === 'add' && <RouteForm action={extra.customRouteAdd} busy={busy} feedback={feedback} cancel={back}
              save={(name, input) => void change(() => routes.add(name, input), { kind: 'list' }, extra.customRouteImporting)} />}
            {view.kind === 'plugins' && selected && <PluginApprovals id={selected.id} />}
            {view.kind === 'edit' && selected && !config.loading && config.data !== undefined &&
              <RouteForm action={extra.customRouteSave} busy={busy} feedback={feedback} cancel={back}
                initialName={selected.name} initialInput={config.data}
                save={(name, input) => void change(() => routes.edit(selected.id, name, input), { kind: 'detail', id: selected.id })} />}
            {view.kind === 'remove' && selected && <div className="route-settings__form">
              <Dialog.Description className="dialog__desc">{fmt(extra.customRouteRemoveConfirm, { name: selected.name })}</Dialog.Description>
              {feedback}
              <div className="dialog__actions">
                <button type="button" className="btn btn--ghost" disabled={busy} onClick={back}>{t.action.cancel}</button>
                <button type="button" className="btn btn--danger" disabled={busy}
                  onClick={() => void change(() => routes.remove(selected.id), { kind: 'list' })}>{extra.customRouteRemoveShort}</button>
              </div>
            </div>}
          </div>
        </Dialog.Popup>
      </Dialog.Viewport>
    </Dialog.Portal>
  </Dialog.Root>
}

function BuiltInSources() {
  const sources = useRemote(() => window.panda.routes.builtInSources(), [])
  if (sources.loading) return <Spinner />
  if (sources.error) return <ErrorState error={sources.error} retry={sources.reload} />
  if (!sources.data?.length) return <p className="setrow__value">{extra.customRouteBuiltInEmpty}</p>
  return <ul className="route-settings__sources">
    {sources.data.map((name, index) => <li className="setrow" key={index}><span className="setrow__label">{name}</span></li>)}
  </ul>
}

function PluginApprovals({ id }: { id: string }) {
  const result = useRemote(() => window.panda.routes.plugins!(id), [id])
  const [pending, setPending] = useState('')
  const [problem, setProblem] = useState('')
  if (result.loading) return <Spinner />
  if (result.error) return <ErrorState error={result.error} retry={result.reload} />
  return <div className="route-settings__form">
    {result.data?.length === 0 && <p className="setrow__value">{extra.tvBoxNoPlugins}</p>}
    {result.data?.map(review => <div className="route-settings__form" key={review.scope + review.spec.url}>
      <label>{extra.customRouteConfig}<textarea className="route-settings__input" rows={2} value={review.spec.url} readOnly spellCheck={false} /></label>
      <label>{extra.tvBoxFingerprint}<textarea className="route-settings__input" rows={2} value={review.sha256} readOnly spellCheck={false} /></label>
      <button type="button" className="btn btn--primary" disabled={review.approved || Boolean(pending)} onClick={() => {
        setProblem(''); setPending(review.sha256)
        void window.panda.routes.approvePlugin!(id, review).then(result.reload).catch(error => setProblem(errorText(error))).finally(() => setPending(''))
      }}>{review.approved ? extra.tvBoxApproved : pending === review.sha256 ? extra.customRouteWorking : extra.tvBoxApprove}</button>
    </div>)}
    {problem && <p className="route-settings__feedback route-settings__feedback--error" role="alert">{problem}</p>}
  </div>
}

function RouteForm({ action, initialName = '', initialInput = '', busy, feedback, cancel, save }: {
  action: string
  initialName?: string
  initialInput?: string
  busy: boolean
  feedback: ReactNode
  cancel: () => void
  save: (name: string, input: string) => void
}) {
  const [name, setName] = useState(initialName)
  const [input, setInput] = useState(initialInput)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (input.trim() && !busy) save(name, input)
  }
  return <form className="route-settings__form" onSubmit={submit}>
    <label>{extra.customRouteName}
      <input className="route-settings__input" value={name} onChange={event => setName(event.target.value)} maxLength={MAX_ROUTE_NAME} disabled={busy} />
    </label>
    <label>{extra.customRouteConfig}
      <textarea className="route-settings__input" value={input} onChange={event => setInput(event.target.value)}
        placeholder={extra.customRouteConfigHint} maxLength={MAX_ROUTE_BYTES} autoCapitalize="off" autoCorrect="off" spellCheck={false}
        rows={5} disabled={busy} required />
    </label>
    {feedback}
    <div className="dialog__actions">
      <button type="button" className="btn btn--ghost" disabled={busy} onClick={cancel}>{t.action.cancel}</button>
      <button type="submit" className="btn btn--primary" disabled={!input.trim() || busy}>{action}</button>
    </div>
  </form>
}
