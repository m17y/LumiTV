import type { DanmuPlatform } from '../shared/api'

/** 观众为这部作品选过的弹幕源：一个剧里每一集都该沿用，不该每集重挑。 */
export interface DanmuChoice {
  candidateId?: string
  keyword?: string
  platform?: DanmuPlatform
}

const choices = new Map<string, DanmuChoice>()

export function readDanmuChoice(workId: string): DanmuChoice | undefined {
  return choices.get(workId)
}

/**
 * 记住选择。空选择（清掉候选和关键词，回到自动匹配）会把记录删掉，
 * 这样"重新自动匹配"不会被上一次的手动指定拖住。
 */
export function writeDanmuChoice(workId: string, choice: DanmuChoice): void {
  if (!choice.candidateId && !choice.keyword && !choice.platform) {
    choices.delete(workId)
    return
  }
  choices.set(workId, { ...choice })
}

/** 只给测试用：模块级记忆必须能在用例之间清干净。 */
export function resetDanmuChoices(): void {
  choices.clear()
}
