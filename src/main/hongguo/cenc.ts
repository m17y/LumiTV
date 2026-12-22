import { createDecipheriv } from 'node:crypto'

/**
 * 红果短剧的 App 接口给的是 CENC（cenc-aes-ctr）加密后的 MP4：每个采样用同一个 AES-128 密钥、
 * 各带一个 8 字节 IV 单独做 AES-CTR。Chromium 的 <video> 不认这种加密，所以自己解：
 * 按 stsz / stsc / stco 找到每个采样的位置，用 senc 里的 IV 解密，再把 sample entry 从
 * encv / enca 改回原来的编码（hvc1 / mp4a），把加密相关的盒子改成 free（解析器直接跳过）。
 *
 * 只支持实测过的这一种布局（普通 mp4、senc 不带 subsample）。遇到别的布局就抛错，
 * 不去猜；调用方按「这一集取流失败」处理。
 */

interface Box { type: string; start: number; end: number; body: number }

function* boxes(buf: Buffer, start: number, end: number): Generator<Box> {
  let at = start
  while (at + 8 <= end) {
    const size = buf.readUInt32BE(at)
    const type = buf.toString('latin1', at + 4, at + 8)
    let next: number
    let body: number
    if (size === 1) {
      if (at + 16 > end) return
      next = at + Number(buf.readBigUInt64BE(at + 8))
      body = at + 16
    } else if (size === 0) {
      next = end
      body = at + 8
    } else {
      next = at + size
      body = at + 8
    }
    if (next <= at || next > end) return
    yield { type, start: at, end: next, body }
    at = next
  }
}

function first(buf: Buffer, start: number, end: number, type: string): Box | undefined {
  for (const box of boxes(buf, start, end)) if (box.type === type) return box
  return undefined
}

function boxAt(buf: Buffer, start: number): Box {
  const size = buf.readUInt32BE(start)
  const body = buf.readUInt32BE(start + 8) === 1 ? start + 16 : start + 8
  return { type: buf.toString('latin1', start + 4, start + 8), start, end: start + size, body }
}

interface Encryption { perSampleIvSize: number; originalFormat: string }

/** 从 stsd 的 sample entry（encv / enca）里读出 per-sample IV 大小和原编码。 */
function readEncryption(buf: Buffer, entry: Box): Encryption | undefined {
  if (entry.type !== 'encv' && entry.type !== 'enca') return undefined
  // VisualSampleEntry 头尾 78 字节，AudioSampleEntry 28 字节；之后才是子盒子。
  const skip = entry.type === 'encv' ? 78 : 28
  const sinf = first(buf, entry.body + skip, entry.end, 'sinf')
  if (!sinf) return undefined
  const frma = first(buf, sinf.body, sinf.end, 'frma')
  const schi = first(buf, sinf.body, sinf.end, 'schi')
  const tenc = schi ? first(buf, schi.body, schi.end, 'tenc') : undefined
  if (!frma || !tenc) return undefined
  const originalFormat = buf.toString('latin1', frma.body, frma.body + 4)
  // FullBox(4) + reserved(2) + default_IsProtected(1) + default_Per_Sample_IV_Size(1) + KID(16)
  const perSampleIvSize = buf.readUInt8(tenc.body + 7)
  return { perSampleIvSize, originalFormat }
}

interface Sample { offset: number; size: number }

function trackSamples(buf: Buffer, stbl: Box): Sample[] | undefined {
  const stsz = first(buf, stbl.body, stbl.end, 'stsz')
  const stsc = first(buf, stbl.body, stbl.end, 'stsc')
  const stco = first(buf, stbl.body, stbl.end, 'stco')
  const co64 = stco ? undefined : first(buf, stbl.body, stbl.end, 'co64')
  if (!stsz || !stsc || (!stco && !co64)) return undefined
  const sampleCount = buf.readUInt32BE(stsz.body + 8)
  const fixed = buf.readUInt32BE(stsz.body + 4)
  const sizes: number[] = []
  for (let i = 0; i < sampleCount; i += 1) {
    sizes.push(fixed || buf.readUInt32BE(stsz.body + 12 + i * 4))
  }
  const entryCount = buf.readUInt32BE(stsc.body + 4)
  const entries: { firstChunk: number; perChunk: number }[] = []
  for (let i = 0; i < entryCount; i += 1) {
    const at = stsc.body + 8 + i * 12
    entries.push({ firstChunk: buf.readUInt32BE(at), perChunk: buf.readUInt32BE(at + 4) })
  }
  const chunkCount = buf.readUInt32BE((stco ?? co64)!.body + 4)
  const chunks: number[] = []
  for (let i = 0; i < chunkCount; i += 1) {
    const at = (stco ?? co64)!.body + 8 + i * (co64 ? 8 : 4)
    chunks.push(co64 ? Number(buf.readBigUInt64BE(at)) : buf.readUInt32BE(at))
  }
  const samples: Sample[] = []
  let index = 0
  let rule = 0
  for (let chunk = 1; chunk <= chunkCount; chunk += 1) {
    while (rule + 1 < entries.length && entries[rule + 1]!.firstChunk <= chunk) rule += 1
    const perChunk = entries[rule]?.perChunk ?? 0
    let offset = chunks[chunk - 1]!
    for (let k = 0; k < perChunk; k += 1) {
      const size = sizes[index]
      if (size === undefined) break
      samples.push({ offset, size })
      offset += size
      index += 1
    }
  }
  return index === sampleCount ? samples : undefined
}

/**
 * 解开 CENC 加密的 MP4（只动内存里的副本），返回可以直接交给 <video> 的普通 MP4。
 * keyHex 是 SDK 的 contentKey.key（32 位十六进制）。
 */
export function decryptCencMp4(input: Buffer, keyHex: string): Buffer {
  if (!/^[0-9a-f]{32}$/i.test(keyHex)) throw new Error('红果的内容密钥格式不对')
  const key = Buffer.from(keyHex, 'hex')
  const buf = Buffer.from(input)
  const moov = first(buf, 0, buf.length, 'moov')
  if (!moov) throw new Error('取回来的不是一个完整的 MP4')
  let touched = 0
  let freed = 0
  for (const trak of boxes(buf, moov.body, moov.end)) {
    if (trak.type !== 'trak') continue
    const mdia = first(buf, trak.body, trak.end, 'mdia')
    const minf = mdia && first(buf, mdia.body, mdia.end, 'minf')
    const stbl = minf && first(buf, minf.body, minf.end, 'stbl')
    if (!stbl) continue
    const stsd = first(buf, stbl.body, stbl.end, 'stsd')
    if (!stsd) continue
    const entryCount = buf.readUInt32BE(stsd.body + 4)
    let at = stsd.body + 8
    for (let i = 0; i < entryCount; i += 1) {
      const entry = boxAt(buf, at)
      const encryption = readEncryption(buf, entry)
      if (!encryption) { at = entry.end; continue }
      if (encryption.perSampleIvSize !== 8 && encryption.perSampleIvSize !== 16) throw new Error('不支持的加密参数')
      const senc = first(buf, stbl.body, stbl.end, 'senc')
      const samples = trackSamples(buf, stbl)
      if (!senc || !samples) throw new Error('取回来的 MP4 没有采样加密信息')
      const flags = buf.readUInt32BE(senc.body) & 0x00ffffff
      const count = buf.readUInt32BE(senc.body + 4)
      if (flags & 0x02) throw new Error('不支持带子采样的加密')
      const ivSize = encryption.perSampleIvSize
      if (senc.body + 8 + count * ivSize > senc.end) throw new Error('取回来的 MP4 加密表不完整')
      if (count > samples.length) throw new Error('取回来的 MP4 加密表比采样还多')
      for (let i = 0; i < count; i += 1) {
        const iv = buf.subarray(senc.body + 8 + i * ivSize, senc.body + 8 + (i + 1) * ivSize)
        const block = Buffer.alloc(16)
        if (ivSize === 16) iv.copy(block)
        else iv.copy(block, 0) // CENC：8 字节 IV 放计数器块高位，低 8 字节从 0 开始计
        const { offset, size } = samples[i]!
        const decipher = createDecipheriv('aes-128-ctr', key, block)
        const plain = Buffer.concat([decipher.update(buf.subarray(offset, offset + size)), decipher.final()])
        plain.copy(buf, offset)
      }
      // sample entry 改回原编码，sinf / senc 等改成 free：解析器直接跳过，不会再当成加密流。
      buf.write(encryption.originalFormat, entry.start + 4, 'latin1')
      const sinf = first(buf, entry.body + (entry.type === 'encv' ? 78 : 28), entry.end, 'sinf')
      for (const dead of ['senc', 'saiz', 'saio']) {
        for (const box of boxes(buf, stbl.body, stbl.end)) {
          if (box.type === dead) { buf.write('free', box.start + 4, 'latin1'); freed += 1 }
        }
      }
      if (sinf) { buf.write('free', sinf.start + 4, 'latin1'); freed += 1 }
      touched += 1
      at = entry.end
    }
  }
  if (!touched) throw new Error('这一集没有找到加密的轨道')
  return buf
}

/** 没有加密的普通 MP4：原样返回，但仍然要能识别。 */
export function isCencMp4(input: Buffer): boolean {
  const moov = first(input, 0, input.length, 'moov')
  if (!moov) return false
  return input.includes(Buffer.from('encv')) || input.includes(Buffer.from('enca'))
}
