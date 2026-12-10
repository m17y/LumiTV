import type { EpisodeRange } from '../contract/rules'
import { fmt, t } from '../contract/copy'

export function pagedEpisodeRanges(count: number, size: number, numbers?: number[]): EpisodeRange[] {
  if (count <= 0 || size <= 0) return []
  const ranges: EpisodeRange[] = []
  for (let from = 1; from <= count; from += size) {
    const to = Math.min(count, from + size - 1)
    if (numbers && !numbers.some(number => number >= from && number <= to)) continue
    ranges.push({ from, to, label: fmt(t.status.range, { a: from, b: to }) })
  }
  return ranges
}
