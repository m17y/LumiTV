import { allowedPort } from './custom-route-address'

export function parseTvBoxService(value: string): { origin: string; token: string } {
  const address = new URL(value.trim())
  const token = new URLSearchParams(address.hash.slice(1)).get('pair') ?? ''
  if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password ||
    !/^[A-Za-z\d_-]{16,128}$/.test(token) || (address.port && !allowedPort(Number(address.port)))) {
    throw new Error('请填写电视线路页的完整配对链接')
  }
  return { origin: address.origin, token }
}

export function isTvBoxMediaPath(path: string): boolean {
  return /^\/(?:__panda|api)\/spider\/media\/[a-f\d-]{36}$/.test(path)
}

export function nativeMediaUrl(raw: string, base: string): URL {
  const url = new URL(raw, base)
  if (url.origin !== new URL(base).origin || !isTvBoxMediaPath(url.pathname) || url.username || url.password || url.search || url.hash) {
    throw new Error('TVBox 插件返回了无效的本地播放地址')
  }
  return url
}
