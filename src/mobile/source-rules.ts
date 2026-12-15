import { RemoteSourceRules, SOURCE_RULES_CACHE, SOURCE_RULES_TIMEOUT_MS, SOURCE_RULES_URLS, validSourceRulesText } from '../shared/source-rules'
import { firstAnswer } from '../shared/first-answer'
import { proxyFetch, storageRead, storageWrite } from './native-bridge'

export function mobileSourceRules(updated: () => void) {
  return new RemoteSourceRules({
    download: () => firstAnswer(SOURCE_RULES_URLS, async (url, signal) => {
      const response = await proxyFetch(url, {
        headers: { Accept: 'application/json' },
        timeoutMs: SOURCE_RULES_TIMEOUT_MS,
        followRedirects: false,
        publicOnly: true,
        signal,
      })
      if (response.status !== 200) throw new Error('Default sources HTTP ' + response.status)
      // 同桌面端：只有真清单才算答对，200 的错误页要继续等别的镜像。
      return validSourceRulesText(response.text)
    }),
    read: () => storageRead(SOURCE_RULES_CACHE),
    bundled: async () => {
      const response = await fetch('./resources/play-sources.json')
      if (!response.ok) throw new Error('Default sources asset HTTP ' + response.status)
      return response.text()
    },
    write: text => storageWrite(SOURCE_RULES_CACHE, text),
    updated,
  })
}
