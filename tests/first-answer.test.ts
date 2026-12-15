import { expect, it } from 'vitest'
import { firstAnswer } from '../src/shared/first-answer'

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

it('refuses to run without a mirror', async () => {
  await expect(firstAnswer([], async () => 'never')).rejects.toThrow('no mirror')
})
