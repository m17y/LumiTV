import { readFile } from 'node:fs/promises'
import { CustomRoutes, MAX_ROUTE_BYTES, RouteHttpError, routeUrl, type RouteRead } from '../../shared/custom-routes'
import { atomicWrite } from '../state'
import { getText, NetworkHttpError } from './network'
import { desktopSpiders } from './tvbox-runtime'

export const readRoute: RouteRead = (url, options) => getText(routeUrl(url.href), {
  signal: options?.signal ?? AbortSignal.timeout(10_000),
  headers: options?.headers ?? { 'User-Agent': 'okhttp/4.12.0' },
  method: options?.method,
  body: options?.body,
}, MAX_ROUTE_BYTES)
  .catch((error: unknown) => { throw error instanceof NetworkHttpError ? new RouteHttpError(error.status) : error })

export function desktopCustomRoutes(path: string) {
  const spiders = desktopSpiders()
  return new CustomRoutes({
    read: async () => {
      try { return await readFile(path, 'utf8') }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
    },
    write: value => atomicWrite(path, value),
  }, readRoute, spiders)
}
