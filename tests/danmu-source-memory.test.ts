import { beforeEach, describe, expect, it } from 'vitest'
import { readDanmuChoice, resetDanmuChoices, writeDanmuChoice } from '../src/renderer/danmu-memory'

describe('danmu source memory', () => {
  beforeEach(() => resetDanmuChoices())

  it('remembers the source a viewer picked for a work', () => {
    writeDanmuChoice('db-1', { candidateId: 'tencent:abc' })
    expect(readDanmuChoice('db-1')).toEqual({ candidateId: 'tencent:abc' })
    // 别的作品不该跟着变
    expect(readDanmuChoice('db-2')).toBeUndefined()
  })

  it('remembers a hand-typed keyword too', () => {
    writeDanmuChoice('db-1', { keyword: '庆余年 第一季' })
    expect(readDanmuChoice('db-1')).toEqual({ keyword: '庆余年 第一季' })
  })

  it('forgets the choice when the viewer goes back to automatic matching', () => {
    writeDanmuChoice('db-1', { candidateId: 'youku:xyz' })
    writeDanmuChoice('db-1', {})
    expect(readDanmuChoice('db-1')).toBeUndefined()
  })

  it('does not alias the stored object', () => {
    const choice = { candidateId: 'tencent:abc' }
    writeDanmuChoice('db-1', choice)
    choice.candidateId = 'tencent:changed'
    expect(readDanmuChoice('db-1')).toEqual({ candidateId: 'tencent:abc' })
  })
})
