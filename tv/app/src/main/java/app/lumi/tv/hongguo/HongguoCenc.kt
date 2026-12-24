package app.lumi.tv.hongguo

import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * 红果 App 接口给的 CENC（cenc-aes-ctr）加密 MP4：每个采样同一把 AES-128 密钥、各带 8 字节 IV。
 * 和 src/main/hongguo/cenc.ts 是同一套解析（stsz / stsc / stco / senc），只支持实测过的那一种
 * 普通 mp4、senc 不带 subsample 的布局；遇到别的布局就抛错。
 */
object HongguoCenc {
    private class Box(val type: String, val start: Int, val end: Int, val body: Int)

    private fun u32(buf: ByteArray, at: Int): Long =
        (((buf[at].toLong() and 0xff) shl 24) or ((buf[at + 1].toLong() and 0xff) shl 16) or
            ((buf[at + 2].toLong() and 0xff) shl 8) or (buf[at + 3].toLong() and 0xff))

    private fun u64(buf: ByteArray, at: Int): Long = (u32(buf, at) shl 32) or u32(buf, at + 4)

    private fun tag(buf: ByteArray, at: Int): String = String(buf, at, 4, Charsets.ISO_8859_1)

    private fun putTag(buf: ByteArray, at: Int, text: String) {
        for (i in 0 until 4) buf[at + i] = text[i].code.toByte()
    }

    private fun boxes(buf: ByteArray, start: Int, end: Int): List<Box> {
        val out = ArrayList<Box>()
        var at = start
        while (at + 8 <= end) {
            val size = u32(buf, at)
            val type = tag(buf, at + 4)
            val next: Long
            val body: Int
            if (size == 1L) {
                if (at + 16 > end) return out
                next = at + u64(buf, at + 8)
                body = at + 16
            } else if (size == 0L) {
                next = end.toLong()
                body = at + 8
            } else {
                next = at + size
                body = at + 8
            }
            if (next <= at || next > end) return out
            out.add(Box(type, at, next.toInt(), body))
            at = next.toInt()
        }
        return out
    }

    private fun first(buf: ByteArray, start: Int, end: Int, type: String): Box? =
        boxes(buf, start, end).firstOrNull { it.type == type }

    private fun boxAt(buf: ByteArray, start: Int): Box {
        val size = u32(buf, start).toInt()
        val body = if (u32(buf, start + 8) == 1L) start + 16 else start + 8
        return Box(tag(buf, start + 4), start, start + size, body)
    }

    private class Encryption(val perSampleIvSize: Int, val originalFormat: String)

    private fun readEncryption(buf: ByteArray, entry: Box): Encryption? {
        if (entry.type != "encv" && entry.type != "enca") return null
        val skip = if (entry.type == "encv") 78 else 28
        val sinf = first(buf, entry.body + skip, entry.end, "sinf") ?: return null
        val frma = first(buf, sinf.body, sinf.end, "frma")
        val schi = first(buf, sinf.body, sinf.end, "schi")
        val tenc = schi?.let { first(buf, it.body, it.end, "tenc") }
        if (frma == null || tenc == null) return null
        val originalFormat = tag(buf, frma.body)
        val perSampleIvSize = buf[tenc.body + 7].toInt() and 0xff
        return Encryption(perSampleIvSize, originalFormat)
    }

    private class Sample(val offset: Int, val size: Int)

    private fun trackSamples(buf: ByteArray, stbl: Box): List<Sample>? {
        val stsz = first(buf, stbl.body, stbl.end, "stsz")
        val stsc = first(buf, stbl.body, stbl.end, "stsc")
        val stco = first(buf, stbl.body, stbl.end, "stco")
        val co64 = if (stco == null) first(buf, stbl.body, stbl.end, "co64") else null
        if (stsz == null || stsc == null || (stco == null && co64 == null)) return null
        val sampleCount = u32(buf, stsz.body + 8).toInt()
        val fixed = u32(buf, stsz.body + 4).toInt()
        val sizes = IntArray(sampleCount)
        for (i in 0 until sampleCount) sizes[i] = if (fixed != 0) fixed else u32(buf, stsz.body + 12 + i * 4).toInt()
        val entryCount = u32(buf, stsc.body + 4).toInt()
        val firstChunk = IntArray(entryCount)
        val perChunk = IntArray(entryCount)
        for (i in 0 until entryCount) {
            val at = stsc.body + 8 + i * 12
            firstChunk[i] = u32(buf, at).toInt()
            perChunk[i] = u32(buf, at + 4).toInt()
        }
        val chunkBox = stco ?: co64!!
        val chunkCount = u32(buf, chunkBox.body + 4).toInt()
        val chunks = IntArray(chunkCount)
        for (i in 0 until chunkCount) {
            val at = chunkBox.body + 8 + i * if (co64 != null) 8 else 4
            chunks[i] = if (co64 != null) u64(buf, at).toInt() else u32(buf, at).toInt()
        }
        val samples = ArrayList<Sample>(sampleCount)
        var index = 0
        var rule = 0
        for (chunk in 1..chunkCount) {
            while (rule + 1 < entryCount && firstChunk[rule + 1] <= chunk) rule += 1
            val each = if (rule < entryCount) perChunk[rule] else 0
            var offset = chunks[chunk - 1]
            for (k in 0 until each) {
                if (index >= sampleCount) break
                val size = sizes[index]
                samples.add(Sample(offset, size))
                offset += size
                index += 1
            }
        }
        return if (index == sampleCount) samples else null
    }

    private fun hexBytes(hex: String): ByteArray {
        val out = ByteArray(hex.length / 2)
        for (i in out.indices) out[i] = hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        return out
    }

    private val KEY_HEX = Regex("^[0-9a-fA-F]{32}$")

    /** 解开 CENC 加密的 MP4（只动内存里的副本）。keyHex 是 SDK 的 contentKey.key（32 位十六进制）。 */
    fun decryptCencMp4(input: ByteArray, keyHex: String): ByteArray {
        if (!KEY_HEX.matches(keyHex)) throw HongguoError("红果的内容密钥格式不对")
        val keyBytes = hexBytes(keyHex)
        val buf = input.copyOf()
        val moov = first(buf, 0, buf.size, "moov") ?: throw HongguoError("取回来的不是一个完整的 MP4")
        var touched = 0
        for (trak in boxes(buf, moov.body, moov.end)) {
            if (trak.type != "trak") continue
            val mdia = first(buf, trak.body, trak.end, "mdia") ?: continue
            val minf = first(buf, mdia.body, mdia.end, "minf") ?: continue
            val stbl = first(buf, minf.body, minf.end, "stbl") ?: continue
            val stsd = first(buf, stbl.body, stbl.end, "stsd") ?: continue
            val entryCount = u32(buf, stsd.body + 4).toInt()
            var at = stsd.body + 8
            for (i in 0 until entryCount) {
                val entry = boxAt(buf, at)
                val encryption = readEncryption(buf, entry)
                if (encryption == null) { at = entry.end; continue }
                if (encryption.perSampleIvSize != 8 && encryption.perSampleIvSize != 16) throw HongguoError("不支持的加密参数")
                val senc = first(buf, stbl.body, stbl.end, "senc")
                val samples = trackSamples(buf, stbl)
                if (senc == null || samples == null) throw HongguoError("取回来的 MP4 没有采样加密信息")
                val flags = u32(buf, senc.body) and 0x00ffffff
                val count = u32(buf, senc.body + 4).toInt()
                if (flags and 0x02L != 0L) throw HongguoError("不支持带子采样的加密")
                val ivSize = encryption.perSampleIvSize
                if (senc.body + 8 + count * ivSize > senc.end) throw HongguoError("取回来的 MP4 加密表不完整")
                if (count > samples.size) throw HongguoError("取回来的 MP4 加密表比采样还多")
                val cipher = Cipher.getInstance("AES/CTR/NoPadding")
                val keySpec = SecretKeySpec(keyBytes, "AES")
                for (s in 0 until count) {
                    val ivAt = senc.body + 8 + s * ivSize
                    val block = ByteArray(16)
                    System.arraycopy(buf, ivAt, block, 0, ivSize)
                    val sample = samples[s]
                    cipher.init(Cipher.DECRYPT_MODE, keySpec, IvParameterSpec(block))
                    val plain = cipher.doFinal(buf, sample.offset, sample.size)
                    System.arraycopy(plain, 0, buf, sample.offset, plain.size)
                }
                putTag(buf, entry.start + 4, encryption.originalFormat)
                val skip = if (entry.type == "encv") 78 else 28
                val sinf = first(buf, entry.body + skip, entry.end, "sinf")
                for (dead in listOf("senc", "saiz", "saio")) {
                    for (box in boxes(buf, stbl.body, stbl.end)) {
                        if (box.type == dead) putTag(buf, box.start + 4, "free")
                    }
                }
                if (sinf != null) putTag(buf, sinf.start + 4, "free")
                touched += 1
                at = entry.end
            }
        }
        if (touched == 0) throw HongguoError("这一集没有找到加密的轨道")
        return buf
    }
}
