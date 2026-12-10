import wasmUrl from '@jitl/quickjs-wasmfile-release-sync/wasm?url'
import RELEASE_SYNC from '@jitl/quickjs-wasmfile-release-sync'
import { newQuickJSWASMModuleFromVariant, newVariant } from 'quickjs-emscripten-core'
import { JsSpiders, type SyncRouteRead } from '../shared/js-spiders'
import type { CustomSource } from '../shared/custom-routes'
import type { SpiderCall } from '../shared/local-spiders'

interface NativeBridge {
  request(url: string, options: string): string
  complete(id: string, text: string, error: string): void
  ready(): void
}
declare global {
  interface Window {
    lumiJs: NativeBridge
    lumiJsRun(id: string, source: CustomSource, call: SpiderCall): void
    lumiJsCancel(id: string): void
  }
}

const read: SyncRouteRead = (url, options) => {
  if (options?.signal?.aborted) throw new Error('TVBox 请求已取消')
  const result = JSON.parse(window.lumiJs.request(url.href, JSON.stringify({ ...options, signal: undefined }))) as {
    text: string; url: string; status: number; headers: Record<string, string>; error?: string
  }
  if (result.error) throw new Error(result.error)
  return { ...result, url: new URL(result.url) }
}
const engine = new JsSpiders(async (url, options) => read(url, options), async () => {
  const module = await newQuickJSWASMModuleFromVariant(newVariant(RELEASE_SYNC, { wasmLocation: wasmUrl }))
  return module.newContext()
}, {}, read)
const calls = new Map<string, AbortController>()
window.lumiJsRun = (id, source, call) => {
  const controller = new AbortController()
  calls.set(id, controller)
  void engine.run(source, call, controller.signal).then(result => window.lumiJs.complete(id, result.text, ''),
    error => window.lumiJs.complete(id, '', error instanceof Error ? error.message : String(error))).finally(() => calls.delete(id))
}
window.lumiJsCancel = id => calls.get(id)?.abort()
window.lumiJs.ready()
