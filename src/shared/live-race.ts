/**
 * Racing the candidate lines of a live channel.
 *
 * Tapping a channel used to attach the first line and wait for it: a dead line costs the guards
 * below (3 s, then 9 s…) before the next one is even tried, so a channel whose first three lines
 * are dead showed a black screen for half a minute. Upstream lists are full of dead lines, which
 * makes that the normal case rather than the exception.
 *
 * So several lines are opened at once and the first one that actually produces media wins. The
 * window is small on purpose: a line is kept only until something wins, and everything else is
 * dropped the moment the race ends, so this costs a few seconds of overlap, not a permanent
 * multiplication of bandwidth.
 */

export type RaceCandidate = { key: string }

/** Answers whether this candidate produced media before the signal aborted. */
export type RaceProbe = (candidate: RaceCandidate, signal: AbortSignal) => Promise<boolean>

export type RaceOptions = {
  /** How many lines may be opened at the same time. */
  cap?: number
  /** Give up after this long and let the caller fall back to trying lines one by one. */
  timeoutMs?: number
}

export type RaceResult = {
  /** Key of the first line that answered, or null when none did within the budget. */
  winner: string | null
  /** Every candidate that was started, in the order it was started. */
  attempted: string[]
}

export const RACE_CAP = 3
/** 一次换台最多探这么多条线路：再多就是这台真的没救了，交给逐条兜底。 */
export const RACE_WINDOW = 8
export const RACE_TIMEOUT_MS = 6_000

/**
 * Opens up to `cap` lines at once and keeps the window full until someone answers or the budget
 * runs out. A probe that fails simply frees its slot for the next candidate.
 */
export async function firstPlayable(
  candidates: readonly RaceCandidate[],
  probe: RaceProbe,
  options: RaceOptions = {},
): Promise<RaceResult> {
  const cap = Math.max(1, Math.floor(options.cap ?? RACE_CAP))
  const timeoutMs = Math.max(0, options.timeoutMs ?? RACE_TIMEOUT_MS)
  const attempted: string[] = []
  if (!candidates.length) return { winner: null, attempted }

  const controller = new AbortController()
  let settled = false
  let next = 0

  return new Promise<RaceResult>(resolve => {
    let live = 0
    let finished = false

    const finish = (winner: string | null) => {
      if (finished) return
      finished = true
      settled = true
      clearTimeout(timer)
      controller.abort()
      resolve({ winner, attempted })
    }

    const timer = setTimeout(() => finish(null), timeoutMs)

    const pump = () => {
      if (finished) return
      while (live < cap && next < candidates.length) {
        const candidate = candidates[next++]!
        attempted.push(candidate.key)
        live += 1
        probe(candidate, controller.signal)
          .then(ok => {
            if (finished) return
            live -= 1
            if (ok) finish(candidate.key)
            else if (next < candidates.length) pump()
            else if (live === 0) finish(null)
          })
          .catch(() => {
            if (finished) return
            live -= 1
            if (next < candidates.length) pump()
            else if (live === 0) finish(null)
          })
      }
    }

    pump()
  })
}
