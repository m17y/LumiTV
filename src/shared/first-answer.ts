/**
 * 同时向所有镜像要同一份内容，谁先成功用谁。
 *
 * 过去是顺序试：第一个超时了才去问第二个。在移动网络上一个超时就是白白等满
 * 4.5 秒，而慢的那个镜像失败并不代表快的那个也失败——日志里两个镜像各超时一次，
 * 清单就整体拉不下来了。并发只取一份，全部失败时也只花一个超时的时间。
 */
export async function firstAnswer<T>(
  urls: readonly string[],
  attempt: (url: string, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!urls.length) throw new Error('no mirror to ask')
  const controller = new AbortController()
  return new Promise<T>((resolve, reject) => {
    let settled = false
    let failures = 0
    for (const url of urls) {
      // 同步抛出的也算一次失败：不能因为某个镜像立刻报错就把整场竞速带走。
      const pending = (async () => attempt(url, controller.signal))()
      void pending.then(
        value => {
          if (settled) return
          settled = true
          controller.abort()
          resolve(value)
        },
        error => {
          if (settled) return
          if (++failures < urls.length) return
          settled = true
          reject(error)
        },
      )
    }
  })
}
