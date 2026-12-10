import type { CustomSource, RouteRead } from './custom-routes'

export interface SpiderJarSpec { url: string; md5: string }
export interface TvBoxPlugin {
  kind: 'js' | 'jar'
  scope: string
  siteKey: string
  ext: string
  spec?: SpiderJarSpec
}
export type SpiderCall =
  | { action: 'home'; filter?: boolean }
  | { action: 'category'; id: string; page: string; filter?: boolean; extend?: Record<string, string> }
  | { action: 'search'; keyword: string; page: string; quick?: boolean }
  | { action: 'detail'; id: string }
  | { action: 'player'; flag: string; id: string; flags?: string[] }
  | { action: 'proxy'; params: Record<string, string> }

export interface SpiderResponse {
  text: string
  url: URL
  nativeMedia?: boolean
}
export interface SpiderReview {
  scope: string
  spec: SpiderJarSpec
  sha256: string
  approved: boolean
}
export interface LocalSpiders {
  configure?(sources: CustomSource[], signal?: AbortSignal): Promise<void>
  run(source: CustomSource, call: SpiderCall, signal?: AbortSignal): Promise<SpiderResponse>
  review?(scope: string, spec: SpiderJarSpec): Promise<SpiderReview>
  approve?(review: SpiderReview): Promise<void>
  sniff?(url: URL, headers: Record<string, string>, signal?: AbortSignal): Promise<SpiderResponse>
  parse?(source: CustomSource, id: string, flag: string, parserIndex: number, signal?: AbortSignal): Promise<SpiderResponse>
  dispose?(): void
}

export type SpiderTransport = RouteRead
