import { createCipheriv } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { decryptCencMp4, isCencMp4 } from '../src/main/hongguo/cenc'
import { pickStream } from '../src/main/data/hongguo-experimental'
import { MediaProxy } from '../src/main/playback/proxy'
import { initialUserState, reduceUser } from '../src/shared/user-state'

/** 自己拼一个最小的 CENC（cenc-aes-ctr，senc 不带子采样）MP4，验证盒子和偏移的读法。 */
function box(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(8 + body.length, 0)
  head.write(type, 4, 'latin1')
  return Buffer.concat([head, body])
}

const fullBox = (version: number, flags: number, body: Buffer) => {
  const head = Buffer.alloc(4)
  head.writeUInt32BE((version << 24) | flags, 0)
  return Buffer.concat([head, body])
}

function encryptedMp4(key: Buffer, ivs: Buffer[], plainSamples: Buffer[], original = 'hvc1') {
  const tenc = box('tenc', fullBox(0, 0, Buffer.concat([
    Buffer.from([0, 0, 1, 8]), // reserved(2), default_IsProtected, default_Per_Sample_IV_Size
    Buffer.alloc(16, 0xab), // KID
  ])))
  const schi = box('schi', tenc)
  const schm = box('schm', fullBox(0, 0, Buffer.concat([Buffer.from('cenc', 'latin1'), Buffer.alloc(4)])))
  const frma = box('frma', Buffer.from(original, 'latin1'))
  const sinf = box('sinf', Buffer.concat([frma, schm, schi]))
  const entry = box('encv', Buffer.concat([Buffer.alloc(78), sinf]))
  const stsd = box('stsd', fullBox(0, 0, Buffer.concat([Buffer.from([0, 0, 0, 1]), entry])))
  const stsz = box('stsz', fullBox(0, 0, Buffer.concat([Buffer.alloc(4), Buffer.from([0, 0, 0, plainSamples.length]), ...plainSamples.map(s => { const b = Buffer.alloc(4); b.writeUInt32BE(s.length); return b })])))
  const stscEntry = Buffer.alloc(12)
  stscEntry.writeUInt32BE(1, 0) // first_chunk
  stscEntry.writeUInt32BE(plainSamples.length, 4) // samples_per_chunk：所有采样挤在一个 chunk 里
  stscEntry.writeUInt32BE(1, 8) // sample_description_index
  const stsc = box('stsc', fullBox(0, 0, Buffer.concat([Buffer.from([0, 0, 0, 1]), stscEntry])))
  const senc = box('senc', fullBox(0, 0, Buffer.concat([Buffer.from([0, 0, 0, plainSamples.length]), ...ivs])))
  const stcoPlaceholder = box('stco', fullBox(0, 0, Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.alloc(4)])))
  const stbl = box('stbl', Buffer.concat([stsd, stsz, stsc, stcoPlaceholder, senc]))
  const minf = box('minf', stbl)
  const mdia = box('mdia', minf)
  const trak = box('trak', mdia)
  const moov = box('moov', trak)
  // 样本放在 moov 之后：一个 mdat 头 8 字节，然后是两个密文采样。
  const cipher = ivs.map((iv, i) => {
    const c = createCipheriv('aes-128-ctr', key, Buffer.concat([iv, Buffer.alloc(8)]))
    return Buffer.concat([c.update(plainSamples[i]!), c.final()])
  })
  const data = Buffer.concat(cipher)
  const mdat = box('mdat', data)
  // 补 stco 偏移：moov 大小 + mdat 头 8 字节。stco 在 stbl 里已经被 concat 拷过一份，得改最终文件。
  const offset = moov.length + 8
  const file = Buffer.concat([moov, mdat])
  const stcoAt = file.indexOf(Buffer.from('stco', 'latin1'))
  file.writeUInt32BE(offset, stcoAt + 12)
  return { file, cipher }
}

describe('红果 CENC 解密', () => {
  it('按 senc 的 IV 解密每个采样，并把加密盒子改回普通 MP4', async () => {
    const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
    const ivs = [Buffer.from('0001020304050607', 'hex'), Buffer.from('08090a0b0c0d0e0f', 'hex')]
    const plain = [Buffer.alloc(64, 0x11), Buffer.alloc(40, 0x22)]
    const { file, cipher } = encryptedMp4(key, ivs, plain)
    expect(isCencMp4(file)).toBe(true)
    const out = Buffer.from(await decryptCencMp4(file, key.toString('hex')))
    expect(out.includes(Buffer.from('encv'))).toBe(false)
    expect(out.includes(Buffer.from('senc'))).toBe(false)
    expect(out.includes(Buffer.from('sinf'))).toBe(false)
    expect(out.includes(cipher[0]!)).toBe(false)
    expect(out.includes(plain[0]!)).toBe(true)
    expect(out.includes(plain[1]!)).toBe(true)
    expect(out.toString('latin1').includes('hvc1')).toBe(true)
  })

  it('不认识的密钥或没有加密轨道的文件会抛错', async () => {
    const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
    const { file } = encryptedMp4(key, [Buffer.alloc(8)], [Buffer.alloc(16)])
    await expect(decryptCencMp4(file, 'not-a-key')).rejects.toThrow()
    await expect(decryptCencMp4(Buffer.from('不是 MP4'), key.toString('hex'))).rejects.toThrow()
  })
})

describe('红果实验清晰度选择', () => {
  const stream = (height: number, extra: Record<string, unknown> = {}) => ({ height, definition: `${height}p`, url: `https://example.test/${height}.mp4`, protected: true, encryption: 'cenc-aes-ctr', ...extra })
  const streams = [stream(360), stream(480), stream(540), stream(720), stream(1080), stream(1080, { hls: true, url: 'https://example.test/master.m3u8' }), stream(1080, { url: undefined })]

  it('按设置里的清晰度取不高于目标的最高一档', () => {
    expect(pickStream(streams as never, '720P')?.height).toBe(720)
    expect(pickStream(streams as never, '1080P')?.height).toBe(1080)
    expect(pickStream(streams as never, '480P')?.height).toBe(480)
  })

  it('4K 没有对应档位就取最高的普通 MP4；只要 HLS 时没有可选流', () => {
    expect(pickStream(streams as never, '4K')?.height).toBe(1080)
    expect(pickStream([streams[5]!] as never, '720P')).toBeUndefined()
    expect(pickStream([stream(1080, { url: undefined })] as never, '720P')).toBeUndefined()
  })

  it('竖屏流的 height 是像素高，优先按 definition 的档位选', () => {
    const portrait = [stream(640, { definition: '360p' }), stream(1280, { definition: '720p' })]
    expect(pickStream(portrait as never, '720P')?.definition).toBe('720p')
  })
})

describe('红果实验设置与本地文件播放', () => {
  it('设置校验认识这个布尔开关，别的值会被拒绝', () => {
    const state = reduceUser(initialUserState(), { type: 'settings', patch: { hongguoExperimental: true } })
    expect(state.settings.hongguoExperimental).toBe(true)
    expect(() => reduceUser(initialUserState(), { type: 'settings', patch: { hongguoExperimental: 'yes' as never } })).toThrow()
  })

  it('解密后的本地文件从本机媒体服务按 Range 流出去', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lumi-hg-file-'))
    const file = join(dir, 'episode.mp4')
    const data = Buffer.alloc(4096, 7)
    writeFileSync(file, data)
    const proxy = new MediaProxy()
    await proxy.start()
    try {
      const url = proxy.registerFile(file)
      const part = await fetch(url, { headers: { Range: 'bytes=100-199' } })
      expect(part.status).toBe(206)
      expect(part.headers.get('content-range')).toBe('bytes 100-199/4096')
      expect(Buffer.from(await part.arrayBuffer())).toEqual(data.subarray(100, 200))
      const all = await fetch(url)
      expect(all.status).toBe(200)
      expect((await all.arrayBuffer()).byteLength).toBe(4096)
      const over = await fetch(url, { headers: { Range: 'bytes=9999-' } })
      expect(over.status).toBe(416)
    } finally {
      await proxy.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
