import { useEffect, useState } from 'react'

/**
 * 一部作品没有横版剧照时，首屏和详情页会拿竖版海报当整屏背景。
 * 真做的话是一层 56px 的全屏高斯，每次换片都要重新栅格化一整屏；把海报先缩成
 * 几十像素宽的小位图再交给浏览器放大，视觉上几乎一样，代价只剩一次几毫秒的 canvas 绘制。
 */
const CACHE = new Map<string, Promise<string | null>>()
const RESOLVED = new Map<string, string | null>()
// 192px 宽在 1080p/1440p 屏上放大后与整屏高斯几乎看不出差别（96px 开始能看出结构），
// 像素量却只有原图的 1/30；再大就是白白多传字节。
const MAX_WIDTH = 192
const MAX_HEIGHT = 320
// 原实现是 blur(56px) 作用在 1080 宽的画面上，缩到这个尺寸时按比例还原同样的模糊半径。
const BLUR_SOURCE_WIDTH = 1080
const BLUR_SOURCE_RADIUS = 56

// 只有经过本机图片代理的地址能让画布不被跨域污染；其余地址直接放弃，退回 CSS 模糊。
const isProxied = (src: string) => src.includes('/asset/')

const render = async (src: string): Promise<string | null> => {
  const image = new Image()
  image.crossOrigin = 'anonymous'
  image.src = src
  try {
    await image.decode()
  } catch {
    return null
  }
  if (!image.naturalWidth || !image.naturalHeight) return null
  const width = MAX_WIDTH
  const height = Math.min(MAX_HEIGHT, Math.max(2, Math.round((MAX_WIDTH * image.naturalHeight) / image.naturalWidth)))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) return null
  try {
    context.filter = `blur(${Math.max(1, Math.round((BLUR_SOURCE_RADIUS * width) / BLUR_SOURCE_WIDTH))}px)`
    context.drawImage(image, 0, 0, width, height)
    return canvas.toDataURL('image/jpeg', 0.82)
  } catch {
    // toDataURL 在跨域污染时抛错，交给调用方退回 CSS 模糊。
    return null
  }
}

const lookup = (src: string): Promise<string | null> => {
  const cached = CACHE.get(src)
  if (cached) return cached
  const pending = isProxied(src) ? render(src) : Promise.resolve(null)
  CACHE.set(src, pending)
  void pending.then((value) => RESOLVED.set(src, value))
  return pending
}

export const ambientBlurred = (src?: string | null): string | null => (!src ? null : RESOLVED.get(src) ?? null)

export function useAmbientBlur(src?: string | null): string | null {
  const [value, setValue] = useState<string | null>(() => ambientBlurred(src))
  useEffect(() => {
    if (!src) {
      setValue(null)
      return
    }
    const hit = RESOLVED.get(src)
    if (hit !== undefined) {
      setValue(hit)
      return
    }
    let alive = true
    void lookup(src).then((result) => {
      if (alive) setValue(result)
    })
    return () => {
      alive = false
    }
  }, [src])
  return value
}
