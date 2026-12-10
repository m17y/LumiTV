import type { Playback } from '../contract/types'

type Marks = Pick<Playback, 'intro' | 'outro'>
const introNames = new Set(['intro', 'opening', 'opening credits', '片头', '片头曲', 'op'])
const outroNames = new Set(['outro', 'credits', 'closing credits', 'end credits', '片尾', '片尾曲', 'ed'])

export function chapterKind(value?: string) {
  const label = value?.trim().toLowerCase() ?? ''
  if (introNames.has(label)) return 'intro'
  if (outroNames.has(label)) return 'outro'
}

function dateSeconds(value?: string) {
  if (!value || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN
  return Date.parse(value) / 1000
}

/** Only an anchored VOD date range can locate a chapter on the playback clock. */
export function hlsChapters(playlist: string): Marks {
  if (!playlist.includes('#EXT-X-DATERANGE:') || !playlist.includes('#EXT-X-ENDLIST')) return {}
  const anchors: { date: number; position: number }[] = []
  const ranges: Map<string, string>[] = []
  let duration = 0
  for (const raw of playlist.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      const date = dateSeconds(line.slice(line.indexOf(':') + 1))
      if (Number.isFinite(date)) anchors.push({ date, position: duration })
    } else if (line.startsWith('#EXTINF:')) {
      const seconds = Number(line.slice(8).split(',')[0])
      if (!Number.isFinite(seconds) || seconds <= 0) return {}
      duration += seconds
    } else if (line.startsWith('#EXT-X-DATERANGE:')) {
      const attributes = new Map<string, string>()
      for (const field of line.slice(line.indexOf(':') + 1).matchAll(/(?:^|,)([A-Z0-9-]+)=(?:"([^"]*)"|([^,]+))/g)) {
        attributes.set(field[1], field[2] ?? field[3])
      }
      ranges.push(attributes)
    }
  }
  const marks: Marks = {}
  for (const range of ranges) {
    const type = chapterKind(range.get('X-TITLE')) ?? chapterKind(range.get('CLASS')?.split('.').pop())
    if (!type) continue
    const date = dateSeconds(range.get('START-DATE'))
    if (!Number.isFinite(date)) continue
    let index = anchors.length - 1
    while (index >= 0 && anchors[index].date > date) index--
    const anchor = anchors[index]
    if (!anchor) continue
    const start = date - anchor.date + anchor.position
    if (start < 0 || start >= duration) continue
    const length = range.has('END-DATE') ? dateSeconds(range.get('END-DATE')) - date
      : range.has('DURATION') ? Number(range.get('DURATION')) : undefined
    if (length !== undefined && (!Number.isFinite(length) || length <= 0 || start + length > duration + 0.1)) continue
    if (type === 'intro' && length !== undefined && start + length < duration) marks.intro = { start, end: start + length }
    if (type === 'outro' && start > 0 && (length === undefined || start + length >= duration - 0.1)) marks.outro = start
  }
  if (marks.intro && marks.outro !== undefined && marks.outro < marks.intro.end) delete marks.outro
  return marks
}
