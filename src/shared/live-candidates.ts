import type { LiveCatalogue, LiveSourceView } from './api'
import { channelKey } from './live'

/**
 * Which address to try next for a channel.
 *
 * The channel's own lines come first: they are already in hand and usually the best. Only once
 * every one of them has been tried does a second source get consulted — for the same station by
 * name, because two lists spell it differently (CCTV-1 / CCTV1 / CCTV-1 高清) and a line that is
 * dead in one list is very often alive in another. That is the whole reason to ship two sources.
 *
 * Lives here rather than in the page so the ordering can be tested without a video element.
 */

export type LiveCandidate = { sourceId: string; channelId: string; line: number; key: string }

export type CandidateChannel = { id: string; name: string; lineCount: number }

export type CandidateContext = {
  channel: CandidateChannel
  sources: LiveSourceView[]
  /** The line the viewer picked, so a channel resumes where it was left. */
  start: number
}

export type LoadCatalogue = (sourceId: string) => Promise<LiveCatalogue | null>

export async function pickLiveCandidate(
  context: CandidateContext,
  tried: readonly string[],
  loadCatalogue: LoadCatalogue,
): Promise<LiveCandidate | null> {
  const { channel, sources } = context
  if (channel.lineCount > 0) {
    for (let index = 0; index < channel.lineCount; index++) {
      const line = (context.start + index) % channel.lineCount
      const key = channel.id + ':' + line
      if (tried.includes(key)) continue
      return { sourceId: '', channelId: channel.id, line, key }
    }
  }

  const wanted = channelKey(channel.name)
  for (const source of sources) {
    // The active source is this channel's own list; it has just been exhausted above.
    if (!source.enabled || source.active) continue
    const catalogue = await loadCatalogue(source.id)
    const twin = catalogue?.channels.find(entry => channelKey(entry.name) === wanted)
    if (!twin) continue
    for (let line = 0; line < twin.lineCount; line++) {
      const key = source.id + ':' + twin.id + ':' + line
      if (tried.includes(key)) continue
      return { sourceId: source.id, channelId: twin.id, line, key }
    }
  }
  return null
}
