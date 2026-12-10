import wasmUrl from '@jitl/quickjs-wasmfile-release-asyncify/wasm?url'
import { newQuickJSAsyncWASMModuleFromVariant, newVariant } from 'quickjs-emscripten-core'
import RELEASE_ASYNC from '@jitl/quickjs-wasmfile-release-asyncify'
import { JsSpiders } from '../shared/js-spiders'
import { CombinedSpiders, RemoteSpiders } from '../shared/remote-spiders'
import { readRoute } from './custom-routes'
import { loadNativeConfig } from './native-bridge'

export function mobileSpiders() {
  const js = new JsSpiders(readRoute, async () => {
    const module = await newQuickJSAsyncWASMModuleFromVariant(newVariant(RELEASE_ASYNC, { wasmLocation: wasmUrl }))
    return module.newContext()
  })
  const native = new RemoteSpiders(async () => {
    const config = await loadNativeConfig()
    if (config.platform === 'android' && config.token) {
      return { origin: config.origin, request: async (operation, payload, signal) => {
        const response = await fetch(config.origin + '/__panda/spider/' + operation, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Panda-Token': config.token },
          body: JSON.stringify(payload), signal: signal ?? AbortSignal.timeout(30_000),
        })
        const result = await response.json() as Record<string, unknown>
        if (!response.ok || result.error) throw new Error(typeof result.error === 'string' ? result.error : 'TVBox 原生插件运行失败')
        return result
      } }
    }
    throw new Error('此站点使用 Android 专用 JAR 插件，仅 Android 手机/平板与 Android TV 支持')
  })
  return new CombinedSpiders(js, native)
}
