export * from '../main/danmu/codec-pure'

// Decompression on mobile is performed natively inside /__lumi/fetch (decompress: 'br' | 'auto').
export function decompressBrotli(bytes: Uint8Array): Uint8Array {
  return bytes
}

export function decompressByEncoding(bytes: Uint8Array): Uint8Array {
  return bytes
}
