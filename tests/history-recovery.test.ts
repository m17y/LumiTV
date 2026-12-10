import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { UserStore } from '../src/main/state'

it('preserves previously committed history in both snapshots when the clock moves backwards', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'panda-history-'))
  const path = join(dir, 'user.json')
  const now = Date.now(), future = now + 2 * 3600_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(future)
  const entry = { id: 'db-42', episode: 2, episodeKey: 'a'.repeat(64), position: 45, duration: 180, at: future }
  try {
    await new UserStore(path).dispatch({ type: 'history:record', entry })
    clock.mockReturnValue(now)
    const reopened = new UserStore(path)
    expect(reopened.get().history).toEqual([entry])
    await expect(reopened.dispatch({ type: 'history:record', entry })).rejects.toThrow('INVALID_INPUT')
    await reopened.dispatch({ type: 'favorite', id: 'db-1' })
    expect(new UserStore(path).get().history).toEqual([entry])
    expect(JSON.parse(readFileSync(path + '.bak', 'utf8')).history).toEqual([entry])
    await reopened.dispatch({ type: 'history:remove', id: entry.id })
    expect((await reopened.dispatch({ type: 'history:restore', entry })).history).toEqual([entry])
  } finally { clock.mockRestore(); rmSync(dir, { recursive: true, force: true }) }
})

it('merges adjacent progress writes and keeps the committed backup across ordered changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'panda-history-'))
  const path = join(dir, 'user.json')
  try {
    const store = new UserStore(path)
    await store.dispatch({ type: 'favorite', id: 'db-1' })
    const entry = { id: 'db-42', episode: 2, position: 5, duration: 180, at: Date.now() }
    const first = store.dispatch({ type: 'history:record', entry })
    const second = store.dispatch({ type: 'history:record', entry: { ...entry, position: 8 } })
    await store.flush()
    expect((await first).history[0]?.position).toBe(8)
    expect((await second).history[0]?.position).toBe(8)
    expect(JSON.parse(readFileSync(path + '.bak', 'utf8')).history).toEqual([])
    await store.dispatch({ type: 'favorite:remove', id: 'db-1' })
    expect(new UserStore(path).get()).toMatchObject({ favorites: [], history: [{ position: 8 }] })
    expect(JSON.parse(readFileSync(path + '.bak', 'utf8')).favorites).toEqual(['db-1'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
