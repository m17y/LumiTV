import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../src/mobile/native-bridge', () => ({
  getNativeConfigSync: () => ({ token: 't', platform: 'android', version: '1', arch: 'arm64', origin: 'http://127.0.0.1:1' }),
  proxyFetch: vi.fn(),
  storageRead: async () => null,
  storageWrite: async () => {},
}))

import { createMobileHongguoClient } from '../src/mobile/hongguo-wasm'

describe('mobile wasm bootstrap', () => {
  it('loads the wasm runtime and creates a client', async () => {
    const wasm = gunzipSync(readFileSync(resolve('src/main/hongguo/hongguo.wasm.gz')))
    vi.stubGlobal('document', { baseURI: 'http://127.0.0.1:1234/index.html' })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(wasm, { status: 200 })))
    const client = await createMobileHongguoClient({ transport: async () => { throw new Error('blocked') } })
    expect(typeof client.listEpisodes).toBe('function')
    expect(typeof client.resolvePlayback).toBe('function')
  }, 60000)
})
