import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { newQuickJSAsyncWASMModuleFromVariant, newVariant } from 'quickjs-emscripten-core'
import RELEASE_ASYNC from '@jitl/quickjs-wasmfile-release-asyncify'
import { JsSpiders } from '../../shared/js-spiders'
import { CombinedSpiders, RemoteSpiders } from '../../shared/remote-spiders'
import { readRoute } from './custom-routes'
import { sniffTvBoxPage } from './tvbox-sniffer'

export function desktopSpiders() {
  const js = new JsSpiders(readRoute, async () => {
    const module = await newQuickJSAsyncWASMModuleFromVariant(newVariant(RELEASE_ASYNC, {
      wasmBinary: async () => Uint8Array.from(await readFile(join(__dirname, 'tvbox.wasm'))).buffer,
    }))
    return module.newContext()
  })
  const native = new RemoteSpiders(async () => {
    throw new Error('此站点使用 Android 专用 JAR 插件，仅 Android 手机/平板与 Android TV 支持')
  })
  return new CombinedSpiders(js, native, sniffTvBoxPage)
}
