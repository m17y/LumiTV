import type { Playback } from '../../contract/types'
import { chapterKind } from '../../shared/playback-chapters'

type Marks = Pick<Playback, 'intro' | 'outro'>

/** Read only complete chapter entries within the MP4 prefix already used for admission. */
function childBox(bytes: Buffer, name: string): Buffer | undefined {
  for (let at = 0; at + 8 <= bytes.length;) {
    const shortSize = bytes.readUInt32BE(at)
    const header = shortSize === 1 ? 16 : 8
    if (at + header > bytes.length) return
    const size = shortSize === 1 ? Number(bytes.readBigUInt64BE(at + 8)) : shortSize || bytes.length - at
    if (!Number.isSafeInteger(size) || size < header) return
    if (bytes.toString('ascii', at + 4, at + 8) === name) return bytes.subarray(at + header, at + size)
    at += size
  }
}

export function mp4Chapters(head: Buffer, duration: number | null): Marks {
  if (duration === null || duration <= 0) return {}
  const movie = childBox(head, 'moov')
  const user = movie && childBox(movie, 'udta')
  const chapters = user && childBox(user, 'chpl')
  if (!chapters || chapters.length < 5 || chapters[0] > 1) return {}
  let at = chapters[0] === 1 ? 8 : 4
  if (at >= chapters.length) return {}
  const count = chapters[at++]
  const marks: Marks = {}
  let previous = -1, previousKind: ReturnType<typeof chapterKind>
  for (let index = 0; index < count; index++) {
    if (at + 9 > chapters.length) return {}
    const start = Number(chapters.readBigUInt64BE(at)) / 10_000_000
    const end = at + 9 + chapters[at + 8]
    if (end > chapters.length || start <= previous || start >= duration) return {}
    if (!marks.intro && previousKind === 'intro') marks.intro = { start: previous, end: start }
    previous = start
    previousKind = chapterKind(chapters.toString('utf8', at + 9, end))
    at = end
  }
  if (previousKind === 'outro' && previous > 0) marks.outro = previous
  return marks
}
