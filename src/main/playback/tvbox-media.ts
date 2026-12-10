import { isTvBoxMediaPath } from '../../shared/tvbox-service'

const origins = new Set<string>()
export function registerTvBoxMediaOrigin(origin: string): void { origins.add(new URL(origin).origin) }
export function isRegisteredTvBoxMedia(url: URL): boolean {
  return origins.has(url.origin) && isTvBoxMediaPath(url.pathname) && !url.username && !url.password && !url.search && !url.hash
}
