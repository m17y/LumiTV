import type { HistoryEntry, Quality } from '../contract/types'
import { historyRecord } from '../contract/rules'

export function playbackHistory(id: string, episode: number, position: number, duration: number, next: number | boolean | undefined, at = Date.now(), keys?: readonly string[]): HistoryEntry | null {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position) || position < 0) return null
  return { ...historyRecord(id, episode, Math.min(position, duration), duration, next, keys), at }
}
export function resolutionQuality(width: number, height: number): Quality | undefined {
  return width >= 3800 || height >= 2100 ? '4K' : width >= 1900 || height >= 1000 ? '1080P' : width >= 1200 || height >= 700 ? '720P' : width >= 600 || height >= 400 ? '480P' : undefined
}
export function bufferedRanges(buffered: TimeRanges, duration: number): { start: number; end: number }[] {
  if (!Number.isFinite(duration) || duration <= 0) return []
  return Array.from({ length: buffered.length }, (_, i) => ({ start: Math.max(0, buffered.start(i)), end: Math.min(duration, buffered.end(i)) })).filter(range => range.end > range.start)
}
/** Only the range containing the playhead can supply the next frame. */
export function playbackBuffer(buffered: TimeRanges, position: number, duration: number) {
  for (let i = 0; i < buffered.length; i++) {
    const end = buffered.end(i)
    if (buffered.start(i) <= position && position <= end) {
      // Media tracks can end a fraction of a frame apart.
      return { ahead: end - position, bufferedToEnd: Number.isFinite(duration) && duration > 0 && end >= duration - 0.05 }
    }
  }
  return { ahead: 0, bufferedToEnd: false }
}

/** Position when the media actually moved; undefined while it stands still or is seeking. */
export function playbackProgress(previous: number, current: number, seeking: boolean): number | undefined {
  if (seeking || !Number.isFinite(current) || current < 0) return undefined
  if (!Number.isFinite(previous) || previous < 0) return current
  return Math.abs(current - previous) > 0.05 ? current : undefined
}

/** The highest-bitrate level carrying the requested picture, or undefined where the source lacks it. */
export function qualityLevelIndex(levels: Array<{ quality?: Quality; index: number; bitrate?: number }>, target: Quality | undefined): number | undefined {
  if (!target) return undefined
  const matches = levels.filter(level => level.quality === target)
  if (!matches.length) return undefined
  return matches.reduce((best, level) => (level.bitrate ?? 0) > (best.bitrate ?? 0) ? level : best).index
}

/**
 * The entries of the line picker: every route the viewer can switch to, with the routes that
 * carry this episode first. The picker must keep offering the other routes even when only one
 * of them can play the current episode, otherwise choosing it strands the viewer with no way back.
 */
export function lineChoices<T extends { key: string }>(playable: T[], all?: T[]): T[] {
  if (!all?.length) return playable
  const known = new Set(playable.map(entry => entry.key))
  return [...playable, ...all.filter(entry => !known.has(entry.key))]
}

/**
 * The number the line picker shows beside a route.
 *
 * A route that answered with this episode reports how long it took; one that answered without it
 * says so outright, which is the thing the viewer actually needs to know before switching.
 */
export function lineHint(entry: { ms?: number; carries?: boolean }): string | undefined {
  if (entry.carries === false) return '无此片'
  if (entry.ms === undefined) return undefined
  return entry.ms < 1000 ? Math.max(1, Math.round(entry.ms)) + ' ms' : (entry.ms / 1000).toFixed(1) + ' s'
}
