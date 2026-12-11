import { useEffect, useState } from 'react'
import type { ProxyConfig } from '../shared/api'
import { extra } from '../copy.extra'
import { Icon } from './components'
import { errorText, useNotify } from './state'

const blank: ProxyConfig = { enabled: false, type: 'socks', host: '127.0.0.1', port: 7890 }

/**
 * Outbound proxy for the Android shell.
 *
 * The carrier's cellular route blackholes most overseas addresses; the same sites open fine over
 * Wi-Fi. A proxy app on the phone is the only practical way out, and every request funnels through
 * the shell's local HTTP server, so one setting covers source searches, catalogues and video.
 */
export function ProxySettings() {
  const [config, setConfig] = useState<ProxyConfig>(blank)
  const [loaded, setLoaded] = useState(false)
  const [password, setPassword] = useState('')
  const [saving, setSaving] = useState(false)
  const notify = useNotify()

  useEffect(() => {
    let alive = true
    window.lumi.app.getProxy?.().then(saved => {
      if (!alive) return
      setConfig(saved)
      setLoaded(true)
    }).catch(() => { if (alive) setLoaded(true) })
    return () => { alive = false }
  }, [])

  const patch = (next: Partial<ProxyConfig>) => setConfig(current => ({ ...current, ...next }))

  const save = async () => {
    if (saving) return
    setSaving(true)
    try {
      await window.lumi.app.setProxy?.({ ...config, password: password || undefined })
      notify(config.enabled ? extra.proxySaved : extra.proxyCleared)
    } catch (error) {
      notify(errorText(error))
    } finally {
      setSaving(false)
    }
  }

  if (!loaded || !window.lumi.app.setProxy) return null
  return <section className="setgroup">
    <h2 className="setgroup__label">{extra.proxyTitle}</h2>
    <p className="setrow__hint proxy-settings__hint">{extra.proxyHint}</p>
    <div className="setrow">
      <span className="setrow__label">{extra.proxyEnable}</span>
      <label className="proxy-settings__toggle">
        <input type="checkbox" checked={config.enabled} onChange={event => patch({ enabled: event.target.checked })} aria-label={extra.proxyEnable} />
        <span className="proxy-settings__toggle-track"><Icon name="check" size="sm" /></span>
      </label>
    </div>
    {config.enabled && <>
      <div className="setrow">
        <span className="setrow__label">{extra.proxyType}</span>
        <div className="proxy-settings__types">
          {(['socks', 'http'] as const).map(type => <button type="button" key={type}
            className={`btn btn--sm${config.type === type ? ' btn--primary' : ''}`}
            onClick={() => patch({ type })}>{type === 'socks' ? 'SOCKS5' : 'HTTP'}</button>)}
        </div>
      </div>
      <div className="setrow">
        <label className="setrow__label" htmlFor="proxy-host">{extra.proxyHost}</label>
        <input id="proxy-host" className="field__input proxy-settings__host" value={config.host}
          placeholder={extra.proxyHostPlaceholder} maxLength={253} onChange={event => patch({ host: event.target.value })} />
      </div>
      <div className="setrow">
        <label className="setrow__label" htmlFor="proxy-port">{extra.proxyPort}</label>
        <input id="proxy-port" className="field__input proxy-settings__port" type="number" min={1} max={65535}
          value={config.port} onChange={event => patch({ port: Number(event.target.value) })} />
      </div>
      <div className="setrow">
        <label className="setrow__label" htmlFor="proxy-user">{extra.proxyUser}</label>
        <input id="proxy-user" className="field__input proxy-settings__host" value={config.username ?? ''}
          maxLength={128} autoComplete="off" onChange={event => patch({ username: event.target.value })} />
      </div>
      <div className="setrow">
        <label className="setrow__label" htmlFor="proxy-pass">{extra.proxyPass}</label>
        <input id="proxy-pass" className="field__input proxy-settings__host" type="password" value={password}
          maxLength={256} autoComplete="new-password" placeholder={config.hasAuth ? '••••••' : ''}
          onChange={event => setPassword(event.target.value)} />
      </div>
    </>}
    <div className="setrow">
      <span className="setrow__hint">{extra.proxyWarn}</span>
      <button type="button" className="btn btn--sm" disabled={saving} onClick={() => void save()}>
        {config.enabled ? extra.proxySave : extra.proxyClear}
      </button>
    </div>
  </section>
}
