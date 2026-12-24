// 红果实验：在 TV 的 WebView 里跑同一份 openhongguo Go wasm（和手机 hongguo-wasm.ts 同一套契约）。
// 所有网络请求、设备档案、结果回传都经 lumiHongguoBridge 交给 Kotlin。
(() => {
  'use strict'
  let seq = 0
  const pendingTransport = new Map()

  function bytesToB64(bytes) {
    let out = ''
    const chunk = 0x8000
    for (let i = 0; i < bytes.length; i += chunk) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunk, bytes.length)))
    }
    return btoa(out)
  }

  function b64ToBytes(text) {
    const bin = atob(text)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
    return out
  }

  const transport = (request) => new Promise((resolve, reject) => {
    const id = ++seq
    pendingTransport.set(id, { resolve, reject })
    try {
      const body = request.body && request.body.length ? bytesToB64(request.body) : ''
      window.lumiHongguoBridge.transportRequest(id, JSON.stringify({
        url: request.url,
        method: request.method || 'GET',
        headers: request.headers || {},
        body,
      }))
    } catch (error) {
      pendingTransport.delete(id)
      reject(error)
    }
  })

  window.__lumiHongguoTransportResult = (id, jsonText) => {
    const entry = pendingTransport.get(id)
    if (!entry) return
    pendingTransport.delete(id)
    try {
      const raw = JSON.parse(jsonText)
      const headers = {}
      for (const key of Object.keys(raw.headers || {})) headers[key] = String(raw.headers[key])
      const cookies = {}
      for (const key of Object.keys(raw.cookies || {})) cookies[key] = String(raw.cookies[key])
      entry.resolve({
        status: Number(raw.status) || 0,
        headers,
        cookies,
        body: b64ToBytes(String(raw.body || '')),
      })
    } catch (error) {
      entry.reject(error)
    }
  }

  window.__lumiHongguoTransportError = (id, message) => {
    const entry = pendingTransport.get(id)
    if (!entry) return
    pendingTransport.delete(id)
    entry.reject(new Error(String(message || '红果网络请求失败')))
  }

  const profile = {
    async load() {
      const value = window.lumiHongguoBridge.profileLoad()
      return value && value.length ? value : null
    },
    async save(json) { window.lumiHongguoBridge.profileSave(String(json)) },
    async reset() { window.lumiHongguoBridge.profileReset() },
  }

  async function boot() {
    const Go = globalThis.Go
    if (!Go) throw new Error('wasm-exec.js 没有加载')
    const response = await fetch('hongguo.wasm')
    if (!response.ok) throw new Error('红果实验的引擎下载失败（' + response.status + '）')
    const bytes = await response.arrayBuffer()
    const go = new Go()
    const { instance } = await WebAssembly.instantiate(bytes, go.importObject)
    void go.run(instance).catch((error) => console.error('hongguo wasm stopped', error))
    let runtime
    for (let attempt = 0; attempt < 400 && !runtime; attempt += 1) {
      runtime = globalThis.__openhongguo
      if (!runtime) await new Promise((resolve) => setTimeout(resolve, 25))
    }
    if (!runtime) throw new Error('红果实验的引擎没有启动')
    const created = runtime.newClient({
      transport,
      profile,
      log: (line) => { try { window.lumiHongguoBridge.log(String(line)) } catch (_) {} },
      options: JSON.stringify({ retryAttempts: 2, deviceResets: 2 }),
    })
    if (!created || !created.call) throw new Error((created && created.error && created.error.message) || '红果实验的引擎没有启动')
    window.__lumiHongguoCall = (id, name, argsJson) => {
      Promise.resolve()
        .then(() => created.call(name, argsJson))
        .then((out) => window.lumiHongguoBridge.callResult(id, out === undefined ? 'null' : String(out)))
        .catch((error) => window.lumiHongguoBridge.callError(id, JSON.stringify({
          code: (error && error.code) || 'UNKNOWN',
          message: (error && error.message) || String(error),
        })))
    }
    window.lumiHongguoBridge.ready()
  }

  boot().catch((error) => {
    try { window.lumiHongguoBridge.fail(String((error && error.stack) || error)) } catch (_) {}
  })
})()
