import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from 'node:zlib'

export * from './codec-pure'

export function decompressBrotli(bytes: Uint8Array): Buffer {
  return brotliDecompressSync(bytes)
}

export function decompressByEncoding(bytes: Buffer, contentEncoding?: string): Buffer {
  const enc = (contentEncoding ?? '').toLowerCase().trim()
  if (!enc || enc === 'identity') return bytes
  try {
    if (enc.includes('br')) return brotliDecompressSync(bytes)
    if (enc.includes('gzip')) return gunzipSync(bytes)
    if (enc.includes('deflate')) {
      try { return inflateSync(bytes) } catch { return inflateRawSync(bytes) }
    }
  } catch {
    return bytes
  }
  return bytes
}
