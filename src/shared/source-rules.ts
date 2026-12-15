import { extra } from '../copy.extra'
import { configRow, routeUrl, validatePublicPort } from './custom-route-address'
import type { SourceRules } from './playback-rules'

export { SOURCE_RULES_URL, SOURCE_RULES_URLS, SOURCE_RULES_URL_FALLBACK } from './brand'
export const SOURCE_RULES_CACHE = 'default-sources-v1'
export const SOURCE_RULES_MAX_BYTES = 512 * 1024
export const SOURCE_RULES_TIMEOUT_MS = 4_500
export const EMPTY_SOURCE_RULES: SourceRules = {
  version: 0, verifiedAt: '', sources: [], maxDropRatio: 0.15, foreignBlockMaxSeconds: 60,
}

const KEY = /^[a-z0-9-]{1,32}$/
const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/
const AD_PATH = /^\/(?:[A-Za-z0-9_-]+\/){2,6}$/

export function validateSourceRules(raw: unknown): SourceRules {
  const { version, verifiedAt, maxDropRatio, foreignBlockMaxSeconds, sources } = configRow(raw)
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version > 0x7fffffff ||
      typeof verifiedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(verifiedAt) ||
      typeof maxDropRatio !== 'number' || !Number.isFinite(maxDropRatio) || maxDropRatio <= 0 || maxDropRatio > 0.15 ||
      typeof foreignBlockMaxSeconds !== 'number' || !Number.isFinite(foreignBlockMaxSeconds) ||
      foreignBlockMaxSeconds < 0 || foreignBlockMaxSeconds > 90 || !Array.isArray(sources)) {
    throw new Error('播放源规则版本或安全限制无效')
  }
  if (sources.length > 30) throw new Error('播放源数量过多')
  const keys = new Set<string>()
  const parsed = sources.map(rawSource => {
    const { key, name, api, enabled, priority, adPaths, fingerprints, excludedRecordIds } = configRow(rawSource)
    if (typeof key !== 'string' || !KEY.test(key) || keys.has(key) || typeof name !== 'string' || name.length > 40 ||
        typeof api !== 'string' || typeof enabled !== 'boolean' || typeof priority !== 'number' || !Number.isFinite(priority)) {
      throw new Error('播放源身份无效')
    }
    keys.add(key)
    validatePublicPort(routeUrl(api))
    if (!Array.isArray(adPaths) || adPaths.some(path => typeof path !== 'string' || !AD_PATH.test(path))) {
      throw new Error('广告路径规则无效')
    }
    if (!Array.isArray(fingerprints) || fingerprints.some(fp => !Array.isArray(fp) || fp.length < 4 || fp.length > 16 ||
        fp.some(n => !Number.isFinite(n) || n <= 0 || n > 20))) {
      throw new Error('广告时长指纹无效')
    }
    if (excludedRecordIds !== undefined && (!Array.isArray(excludedRecordIds) || excludedRecordIds.length > 2048 ||
        excludedRecordIds.some(id => typeof id !== 'string' || !RECORD_ID.test(id)))) {
      throw new Error('片源排除记录无效')
    }
    return { key, name, api, enabled, priority, adPaths, fingerprints, excludedRecordIds }
  })
  return { version, verifiedAt, maxDropRatio, foreignBlockMaxSeconds, sources: parsed }
}

export function parseSourceRules(text: string): SourceRules {
  if (new TextEncoder().encode(text).byteLength > SOURCE_RULES_MAX_BYTES) throw new Error('片源清单过大')
  return validateSourceRules(JSON.parse(text.replace(/^\uFEFF/, '')))
}

/**
 * One mirror's answer, accepted only if it really is a source list.
 *
 * Mirrors race each other, so the first one back wins: a proxy that answers 200 with an error
 * page or an unrelated JSON body must lose to a mirror that answered properly, instead of
 * settling the race with a list nobody can play.
 */
export function validSourceRulesText(text: string): string {
  parseSourceRules(text)
  return text
}

export class RemoteSourceRules {
  private current?: SourceRules
  private flight?: Promise<SourceRules>
  private retryAt = 0
  private failures = 0
  private stale = false

  get usingFallback(): boolean { return this.stale }

  constructor(private readonly io: {
    download(): Promise<string>
    read(): Promise<string | null>
    bundled?(): Promise<string>
    override?(): Promise<string | null>
    write(text: string): Promise<void>
    report?(error: unknown): void
    updated?(): void
  }) {}

  load(retryStale = false): Promise<SourceRules> {
    const force = retryStale && (!this.current || this.stale)
    if (!this.flight && (force || Date.now() >= this.retryAt)) {
      this.flight = this.refresh().finally(() => { this.flight = undefined })
    }
    if (this.current && !force) {
      void this.flight?.catch(() => {})
      return Promise.resolve(this.current)
    }
    return this.flight ?? Promise.reject(new Error(extra.defaultSourcesUnavailable))
  }

  private async readRules(read: () => Promise<string | null>): Promise<SourceRules | undefined> {
    try {
      const text = await read()
      return text === null ? undefined : parseSourceRules(text)
    } catch (error) {
      this.io.report?.(error)
    }
  }

  private async refresh(): Promise<SourceRules> {
    const bundled = this.io.bundled && this.readRules(this.io.bundled)
    if (!this.current && this.io.override) {
      const local = await this.readRules(this.io.override)
      if (local) {
        const shipped = await bundled
        if (!shipped || local.version >= shipped.version) {
          this.stale = false
          this.retryAt = Infinity
          return this.current = local
        }
        this.io.report?.(new Error(`rules override v${local.version} is older than bundled v${shipped.version}; ignored`))
      }
    }
    const [remote, cached, shipped] = await Promise.all([this.readRules(this.io.download), this.readRules(this.io.read), bundled])
    // For equal versions prefer a fresh CDN response, then the active or cached copy.
    let best = remote
    for (const rules of [this.current, cached, shipped]) {
      if (rules && (!best || rules.version > best.version)) best = rules
    }
    this.stale = !remote || best !== remote
    // 失败时退避，而不是每 5 秒再撞一次：蜂窝网络上一个整月都连不上的清单，
    // 每 5 秒重试一次只会把流量和电量烧在同一个超时上。
    if (remote) this.failures = 0
    else this.failures = Math.min(this.failures + 1, 6)
    this.retryAt = Date.now() + (remote ? 15 * 60_000 : Math.min(120_000, 5_000 * 2 ** (this.failures - 1)))
    if (!best) throw new Error(extra.defaultSourcesUnavailable)
    const changed = this.current !== undefined && JSON.stringify(this.current) !== JSON.stringify(best)
    if (!this.current || changed) this.current = best
    if (changed) this.io.updated?.()
    if (remote && best === remote) await this.io.write(JSON.stringify(remote)).catch(error => this.io.report?.(error))
    return this.current
  }
}
