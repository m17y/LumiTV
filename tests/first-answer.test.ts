import { expect, it } from 'vitest'
import { firstAnswer } from '../src/shared/first-answer'
import { validSourceRulesText } from '../src/shared/source-rules'

it('keeps the first mirror that answers and aborts the others', async () => {
  const signals: AbortSignal[] = []
  const answer = firstAnswer(['slow', 'fast'], (url, signal) => {
    signals.push(signal)
    return url === 'fast' ? Promise.resolve('done') : new Promise<string>(() => {})
  })
  await expect(answer).resolves.toBe('done')
  expect(signals).toHaveLength(2)
  expect(signals.every(signal => signal.aborted)).toBe(true)
})

it('answers as soon as one mirror does, without waiting for a slow failure', async () => {
  const answer = firstAnswer(['slow', 'fast'], url => url === 'fast'
    ? Promise.resolve('done')
    : new Promise<string>((_resolve, reject) => setTimeout(() => reject(new Error('timeout')), 5_000)))
  await expect(answer).resolves.toBe('done')
})

it('rejects once every mirror has failed', async () => {
  await expect(firstAnswer(['a', 'b', 'c'], async url => { throw new Error(url) })).rejects.toThrow()
})

it('treats a mirror that throws synchronously as one failure, not as the end of the race', async () => {
  const answer = firstAnswer(['broken', 'fine'], (url) => {
    if (url === 'broken') throw new Error('unconfigured transport host')
    return Promise.resolve('done')
  })
  await expect(answer).resolves.toBe('done')
})

it('lets a real answer beat a 200 that is not an answer at all', async () => {
  // 镜像前面挡的代理会用 200 回一页错误页；谁先回来用谁的前提是它真的答了。
  const answer = firstAnswer(['proxy', 'cdn'], async url => url === 'proxy'
    ? validSourceRulesText(JSON.stringify({ items: [], total: 60 }))
    : validSourceRulesText(JSON.stringify({ version: 7, verifiedAt: '2026-11-24', maxDropRatio: 0.15, foreignBlockMaxSeconds: 45, sources: [] })))
  await expect(answer).resolves.toContain('"version":7')
})

it('refuses to run without a mirror', async () => {
  await expect(firstAnswer([], async () => 'never')).rejects.toThrow('no mirror')
})
