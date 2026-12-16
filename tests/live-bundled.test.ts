import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { bundledLiveAsset } from '../src/shared/live'
import { applyLiveManifest, LIVE_STATE_VERSION, loadLiveChannels, type LiveSourceState } from '../src/shared/live-sources'

/**
 * 桌面端和手机端共用同一份「精选」清单：它第一个地址是 `lumi://bundled/`，
 * 也就是安装包里那份，一个字节的网络都不需要。这条链路断掉的话，
 * 蜂窝上一个台都出不来——正是用户报的那个毛病。
 */
const root = join(process.cwd(), 'resources')

/** 只认包内地址的取文函数：外部地址一律当断网。 */
const packagedOnly = async (url: string): Promise<string> => {
  const asset = bundledLiveAsset(url)
  if (!asset) throw new Error('NO_NETWORK')
  return readFileSync(join(root, asset), 'utf8')
}

describe('the packaged live playlist', () => {
  it('seeds the curated source when every mirror is dead', async () => {
    const state: LiveSourceState = { version: LIVE_STATE_VERSION, sources: [], seededVersion: 0, attempted: [] }
    const seeded = await applyLiveManifest(state, readFileSync(join(root, 'live-sources.json'), 'utf8'), packagedOnly, () => 'src-' + Math.random())
    expect(seeded.changed).toBe(true)
    const curated = seeded.state.sources.find(source => source.builtin === 'curated-https')
    expect(curated).toBeDefined()
    // 地址就是包里那份，不是远端镜像。
    expect(curated!.url).toBe('lumi://bundled/live/curated.m3u')
    expect(curated!.channelCount).toBeGreaterThan(50)
  })

  it('parses into channels the player can use', async () => {
    const { channels } = await loadLiveChannels(
      { id: 's', name: '精选', url: 'lumi://bundled/live/curated.m3u', channelCount: 0, groupCount: 0, enabled: true },
      packagedOnly,
    )
    expect(channels.length).toBeGreaterThan(50)
    for (const channel of channels) {
      expect(channel.lines[0]!.url).toMatch(/^https:\/\//)
    }
  })
})
