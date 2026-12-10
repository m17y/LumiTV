import { useSyncExternalStore } from 'react'

type NavigationState = { pandaIndex: number }
let index = typeof history.state?.pandaIndex === 'number' ? history.state.pandaIndex : 0
if (!history.state || typeof history.state.pandaIndex !== 'number') {
  history.replaceState({ ...history.state, pandaIndex: index } satisfies NavigationState, '')
}

const listeners = new Set<() => void>()
const leaving = new Set<() => void>()
type BackHandler = () => boolean
const backHandlers: BackHandler[] = []
let observedHash = location.hash
function changed() {
  if (location.hash !== observedHash) { leaving.forEach(listener => listener()); observedHash = location.hash }
  if (typeof history.state?.pandaIndex !== 'number') {
    index += 1
    history.replaceState({ ...history.state, pandaIndex: index }, '')
  } else index = history.state.pandaIndex
  listeners.forEach(listener => listener())
}
export function onRouteLeave(listener: () => void) { leaving.add(listener); return () => { leaving.delete(listener) } }
export function registerBackHandler(handler: BackHandler) {
  backHandlers.push(handler)
  return () => {
    const position = backHandlers.lastIndexOf(handler)
    if (position >= 0) backHandlers.splice(position, 1)
  }
}
export function handleBack(): 'handled' | 'back' | 'exit' {
  for (let position = backHandlers.length - 1; position >= 0; position--) {
    try {
      if (backHandlers[position]()) return 'handled'
    } catch {
      /* A broken overlay handler must not swallow the Back key. */
    }
  }
  const raw = (location.hash || '#/').slice(1)
  const queryStart = raw.indexOf('?')
  const path = (queryStart < 0 ? raw : raw.slice(0, queryStart)) || '/'
  if (path !== '/') {
    back('/')
    return 'back'
  }
  return 'exit'
}
addEventListener('hashchange', changed)
addEventListener('popstate', changed)

export function go(path: string, { replace = false }: { replace?: boolean } = {}) {
  const hash = `#${path.startsWith('/') ? path : `/${path}`}`
  if (replace) {
    history.replaceState({ ...history.state, pandaIndex: index }, '', hash)
    changed()
  } else location.hash = hash
}

export function back(fallback = '/') {
  if (index > 0) history.back()
  else go(fallback, { replace: true })
}

export function episodePath(id: string, episode: number, key?: string) {
  return '/play/' + id + '/' + episode + (key ? '?issue=' + key : '')
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useRoute() {
  const hash = useSyncExternalStore(subscribe, () => `${index}:${location.hash || '#/'}`)
  const route = hash.slice(hash.indexOf(':') + 1).slice(1)
  const q = route.indexOf('?')
  const path = q < 0 ? route : route.slice(0, q)
  return { path, query: new URLSearchParams(q < 0 ? '' : route.slice(q + 1)), key: hash, index }
}
