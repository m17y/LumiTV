import { describe, expect, it, vi } from 'vitest'
import { firstPlayable } from '../src/shared/live-race'

const candidates = (...keys: string[]) => keys.map(key => ({ key }))

const later = (ms: number, value: boolean) => new Promise<boolean>(resolve => setTimeout(() => resolve(value), ms))

describe('racing the lines of a live channel', () => {
  it('takes the first line that answers, not the first one listed', async () => {
    const probe = vi.fn(async (candidate: { key: string }) => {
      if (candidate.key === 'dead-1') return later(30, false)
      if (candidate.key === 'dead-2') return later(10, false)
      return later(20, true)
    })
    const result = await firstPlayable(candidates('dead-1', 'dead-2', 'alive'), probe)
    expect(result.winner).toBe('alive')
  })

  it('never opens more lines than the window allows', async () => {
    let open = 0
    let peak = 0
    const probe = async () => {
      open += 1
      peak = Math.max(peak, open)
      await later(15, false)
      open -= 1
      return false
    }
    await firstPlayable(candidates('a', 'b', 'c', 'd', 'e'), probe, { cap: 2 })
    expect(peak).toBe(2)
  })

  it('gives up on its own budget and lets the caller carry on', async () => {
    const seen: AbortSignal[] = []
    const probe = (_candidate: { key: string }, signal: AbortSignal) => {
      seen.push(signal)
      // 永不作答：只有超时能让它结束。
      return new Promise<boolean>(() => {})
    }
    const result = await firstPlayable(candidates('a', 'b', 'c', 'd'), probe, { cap: 2, timeoutMs: 40 })
    expect(result.winner).toBeNull()
    expect(result.attempted).toEqual(['a', 'b'])
    expect(seen.every(signal => signal.aborted)).toBe(true)
  })

  it('reports every line it opened when none of them work', async () => {
    const probe = async () => later(5, false)
    const result = await firstPlayable(candidates('a', 'b', 'c'), probe, { cap: 2 })
    expect(result.winner).toBeNull()
    expect(result.attempted.sort()).toEqual(['a', 'b', 'c'])
  })

  it('does not touch the network for an empty list', async () => {
    const probe = vi.fn()
    expect(await firstPlayable([], probe)).toEqual({ winner: null, attempted: [] })
    expect(probe).not.toHaveBeenCalled()
  })

  it('keeps going when one probe throws', async () => {
    const probe = async (candidate: { key: string }) => {
      if (candidate.key === 'boom') throw new Error('network')
      return later(5, true)
    }
    const result = await firstPlayable(candidates('boom', 'alive'), probe, { cap: 1 })
    expect(result.winner).toBe('alive')
  })
})
