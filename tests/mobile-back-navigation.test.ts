import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

function installBrowserGlobals(initialHash = '#/') {
  let hash = initialHash
  const listeners = new Map<string, Set<() => void>>()
  let state: Record<string, unknown> | null = null
  const historyMock = {
    get state() {
      return state
    },
    replaceState(nextState: Record<string, unknown>, _title: string, url?: string) {
      state = nextState
      if (typeof url === 'string' && url.startsWith('#')) {
        hash = url
      }
    },
    back: vi.fn(),
  }
  const locationMock = {
    get hash() {
      return hash
    },
    set hash(value: string) {
      hash = value
      state = null
      listeners.get('hashchange')?.forEach(fn => fn())
    },
  }
  const addEventListenerMock = (type: string, fn: () => void) => {
    const set = listeners.get(type) ?? new Set()
    set.add(fn)
    listeners.set(type, set)
  }
  vi.stubGlobal('history', historyMock)
  vi.stubGlobal('location', locationMock)
  vi.stubGlobal('addEventListener', addEventListenerMock)
  return { historyMock, locationMock, setHash: (next: string) => { hash = next } }
}

describe('mobile back navigation handler', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('unwinds overlays in LIFO order before navigating back or exiting on home', async () => {
    const { historyMock, setHash } = installBrowserGlobals('#/detail/123')
    const router = await import('../src/renderer/router')

    const closed: string[] = []
    const offFullscreen = router.registerBackHandler(() => {
      closed.push('fullscreen')
      return true
    })
    const offDrawer = router.registerBackHandler(() => {
      closed.push('drawer')
      return true
    })

    expect(router.handleBack()).toBe('handled')
    expect(closed).toEqual(['drawer'])
    offDrawer()

    expect(router.handleBack()).toBe('handled')
    expect(closed).toEqual(['drawer', 'fullscreen'])
    offFullscreen()

    // Non-root route with index 0 falls back to replacing with '/'
    expect(router.handleBack()).toBe('back')
    expect(location.hash).toBe('#/')
    expect(historyMock.back).not.toHaveBeenCalled()

    // Root route returns 'exit' so Android can show double-back exit confirmation
    expect(router.handleBack()).toBe('exit')

    // Navigating deeper increments index so Back steps through browser history
    router.go('/channel/tv')
    expect(location.hash).toBe('#/channel/tv')
    expect(router.handleBack()).toBe('back')
    expect(historyMock.back).toHaveBeenCalledTimes(1)

    // Root with query or empty hash still resolves to exit
    setHash('#/')
    expect(router.handleBack()).toBe('exit')
  })

  it('enables Android predictive back callback and never bypasses handleBackNavigation on API 33+', () => {
    const manifest = readFileSync(resolve('android/app/src/main/AndroidManifest.xml'), 'utf8')
    const mainActivity = readFileSync(resolve('android/app/src/main/java/app/panda/mobile/MainActivity.kt'), 'utf8')

    expect(manifest).toContain('android:enableOnBackInvokedCallback="true"')
    expect(mainActivity).toContain('registerOnBackInvokedCallback')
    expect(mainActivity).toContain('unregisterOnBackInvokedCallback')
    expect(mainActivity).toMatch(/override fun onBackPressed\(\)\s*\{\s*handleBackNavigation\(\)\s*\}/)
    expect(mainActivity).toContain('再按一次返回退出')
  })
})
