import { extra } from '../copy.extra'
import { catalogueRequest, parseCustomCatalogue } from './custom-catalogue'
import { apiHeaders, cmsEndpoint, cmsFallbacks, configRow, inputRouteAddress, isLocalHostName, isNonVodCms, looksLikeRouteAddress, permitLanOrigin, publishedCmsEndpoints, publishedCmsHelp, routeUrl } from './custom-route-address'
import { sha256Hex } from './hash'
import type { LocalSpiders, SpiderJarSpec, SpiderReview, TvBoxPlugin } from './local-spiders'
import { parseTvBoxService } from './tvbox-service'
import type { PlaySource } from './playback-rules'

export { routeUrl } from './custom-route-address'

export interface CustomSource extends PlaySource {
  custom: { type: 0 | 1 | 3 | 4; headers: Record<string, string>; parses?: CustomParse[]; plugin?: TvBoxPlugin; flags?: string[]; parserJar?: { scope: string; spec: SpiderJarSpec } }
}

export type CustomParse = { type: 0 | 1 | 2 | 3; url: string; headers: Record<string, string>; name?: string; ext?: Record<string, unknown> }

export type RouteChild = { name: string; url: string }
export interface CustomRoute {
  id: string
  name: string
  url?: string
  configText?: string
  enabled: boolean
  children: RouteChild[]
  childUrl?: string
  sources: CustomSource[]
  childSources: CustomSource[]
}
type RouteSummary = Pick<CustomRoute, 'id' | 'name' | 'enabled' | 'children' | 'childUrl'>
export interface CustomRoutesSnapshot {
  builtInEnabled: boolean
  routes: RouteSummary[]
  pluginService?: string
}
export interface CustomRoutesApi {
  get(): Promise<CustomRoutesSnapshot>
  config(id: string): Promise<string>
  builtInSources(): Promise<string[]>
  add(name: string, input: string): Promise<CustomRoutesSnapshot>
  edit(id: string, name: string, input: string): Promise<CustomRoutesSnapshot>
  setEnabled(id: string | null, enabled: boolean): Promise<CustomRoutesSnapshot>
  selectChild(id: string, childUrl: string): Promise<CustomRoutesSnapshot>
  remove(id: string): Promise<CustomRoutesSnapshot>
  setPluginService?(address: string): Promise<CustomRoutesSnapshot>
  plugins?(id: string): Promise<SpiderReview[]>
  approvePlugin?(id: string, review: SpiderReview): Promise<void>
}

export const MAX_ROUTE_BYTES = 2 * 1024 * 1024
export const MAX_ROUTE_NAME = 80
const MAX_SAVED_BYTES = 16 * 1024 * 1024
const MAX_ROUTES = 20
const MAX_CHILDREN = 50
export const MAX_SITES = 256
const MAX_ADDRESSES = 8
const REQUEST_CONCURRENCY = 6
const REQUEST_TIMEOUT = 4500
const IMPORT_TIMEOUT = 18000

const entries = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const text = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const jsonStart = /^[\s\uFEFF]*(?:\{|\/[/*])/

async function decodeTvBoxHex(input: string): Promise<string> {
  const value = input.trim().replace(/^\uFEFF/, '')
  if (!value.startsWith('2423')) return input
  const hex = value.replace(/\s+/g, '')
  const separator = hex.indexOf('2324', 4)
  const cipher = hex.slice(separator + 4, -26)
  if (separator <= 4 || !/^[\da-f]+$/i.test(hex) || hex.length % 2 || !cipher.length || cipher.length % 32) return input
  const bytes = (part: string) => Uint8Array.from(part.match(/../g) ?? [], byte => Number.parseInt(byte, 16))
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const padded = (part: string) => encoder.encode(decoder.decode(bytes(part)).padEnd(16, '0').slice(0, 16))
  try {
    const crypto = globalThis.crypto.subtle
    const key = await crypto.importKey('raw', padded(hex.slice(4, separator)), 'AES-CBC', false, ['decrypt'])
    return decoder.decode(await crypto.decrypt({ name: 'AES-CBC', iv: padded(hex.slice(-26)) }, key, bytes(cipher)))
  } catch { throw new Error(extra.customRouteFormat) }
}

function configJson(input: string): Record<string, unknown> {
  let json = input.replace(/^\uFEFF/, '').trim()
  if (!jsonStart.test(json)) {
    const marker = json.lastIndexOf('**')
    const base64 = (marker >= 0 ? json.slice(marker + 2) : json).replace(/\s/g, '')
    if (/^[A-Za-z\d+/_-]+={0,2}$/.test(base64)) {
      try {
        const bytes = Uint8Array.from(atob(base64.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0))
        const decoded = new TextDecoder().decode(bytes).trim()
        if (jsonStart.test(decoded)) json = decoded
      } catch { /* Regular pages and malformed configuration are handled by JSON validation. */ }
    }
  }
  try {
    const clean = json.replace(/"(?:[^"\\]|\\[\s\S])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, token => token.startsWith('"') ? token : ' ')
    return configRow(JSON.parse(clean.replace(/"(?:[^"\\]|\\[\s\S])*"|,(?=\s*[}\]])/g, token => token === ',' ? '' : token)))
  } catch { throw new Error(extra.customRouteFormat) }
}

function configuredParses(value: unknown, base?: string): CustomParse[] {
  const parses: CustomParse[] = []
  for (const entry of entries(value)) {
    const row = configRow(entry)
    const type = Number(row.type ?? 0)
    if (![0, 1, 2, 3].includes(type)) continue
    try {
      const url = type === 2 || type === 3 ? text(row.url) : routeUrl(text(row.url), base).href
      if (!url) continue
      const extension = configRow(row.ext)
      parses.push({ type: type as CustomParse['type'], url, headers: apiHeaders(extension.header ?? row.header ?? row.headers),
        ...(text(row.name) ? { name: text(row.name).slice(0, 120) } : {}), ...(Object.keys(extension).length ? { ext: extension } : {}) })
    } catch { /* Continue to the next usable JSON parser. */ }
    if (parses.length >= 32) break
  }
  return parses
}

/**
 * Only an address the user typed may sit on their own network. A line's content never widens this:
 * a remote subscription that names a private host keeps being refused.
 */
function permitRouteSource(value: string | undefined): void {
  if (!value) return
  for (const line of value.split(/\r?\n/)) {
    const address = line.trim()
    if (!address) continue
    for (const candidate of /^https?:\/\//i.test(address) ? [address] : ['https://' + address, 'http://' + address]) {
      try {
        const url = new URL(candidate)
        if (['http:', 'https:'].includes(url.protocol) && isLocalHostName(url.hostname)) permitLanOrigin(url.origin)
      } catch { /* Not an address after all. */ }
    }
  }
}

/**
 * The saved state is re-validated while it is read back, so the addresses it holds on the user's
 * own network are registered first. Every private address in it was permitted when it was saved:
 * a line's content can only have been stored under an origin the user typed.
 */
function permitSavedAddresses(encoded: string): void {
  for (const [address] of encoded.matchAll(/https?:\/\/[^"\\\s]+/gi)) permitRouteSource(address)
}

function jarSpec(value: unknown, base?: string): SpiderJarSpec | undefined {
  const [url, md5 = ''] = text(value).split(/;md5;/i)
  if (!url) return undefined
  return { url: routeUrl(url, base).href, md5: md5.trim().toLowerCase() }
}

function siteSource(site: Record<string, unknown>, scope: string, base: string | undefined, priority: number, parses: CustomParse[] = [], root: Record<string, unknown> = {}): CustomSource {
  const type = Number(site.type ?? 3)
  if (type !== 0 && type !== 1 && type !== 3 && type !== 4) throw new Error(extra.customRouteUnsupported)
  const rawApi = text(site.api)
  const js = type === 3 && !/^csp_/i.test(rawApi) && /\.m?js(?:$|[?#])/i.test(rawApi)
  const api = type === 3 && !js ? rawApi : routeUrl(rawApi, base).href
  if (!api) throw new Error(extra.customRouteUnsupported)
  if (type === 3 && !js && !/^(?:csp_)?[\w$]+(?:\.[\w$]+)*$/.test(api)) throw new Error(extra.customRouteUnsupported)
  const headers = apiHeaders(site.header ?? site.headers)
  const flags = entries(root.flags).filter((value): value is string => typeof value === 'string').slice(0, 128)
  const custom: CustomSource['custom'] = { type, headers, ...(parses.length ? { parses } : {}), ...(flags.length ? { flags } : {}) }
  if (parses.some(parser => parser.type === 2 || parser.type === 3)) {
    const spec = jarSpec(root.spider, base)
    if (spec) custom.parserJar = { scope, spec }
  }
  if (type === 3) {
    const extension = typeof site.ext === 'string' ? site.ext.trim() : site.ext == null ? '' : JSON.stringify(site.ext)
    const ext = /^(?:\.\.?\/|\/\/)/.test(extension) ? routeUrl(extension, base).href : extension
    custom.plugin = { kind: js ? 'js' : 'jar', scope, siteKey: text(site.key) || api, ext,
      ...(!js ? { spec: jarSpec(site.jar || root.spider, base) } : {}) }
    if (!js && !custom.plugin.spec) throw new Error(extra.customRouteUnsupported)
  }
  const key = 'custom-' + sha256Hex(JSON.stringify([scope, type, api, headers, custom.plugin, custom.parses, custom.flags, custom.parserJar])).slice(0, 24)
  return { key, api, name: (text(site.name) || text(site.key) || (type === 3 ? api : new URL(api).hostname)).slice(0, 80),
    enabled: true, priority, adPaths: [], fingerprints: [], custom }
}

interface ParsedRoute { name: string; children: RouteChild[]; sources: CustomSource[] }

export function parseRoute(input: string, scope: string, base?: string): ParsedRoute {
  const root = configJson(input)
  const sites = entries(root.sites)
  const parses = configuredParses(root.parses, base)
  const children: RouteChild[] = []
  for (const value of [...entries(root.urls), ...entries(root.storeHouse)]) {
    const child = configRow(value)
    try {
      const url = routeUrl(text(child.url ?? child.sourceUrl), base)
      if (children.some(row => row.url === url.href)) continue
      children.push({ name: (text(child.name ?? child.sourceName) || url.hostname).slice(0, 80), url: url.href })
      if (children.length >= MAX_CHILDREN) break
    } catch { /* A malformed sub-repository does not hide the others. */ }
  }
  const sources = [] as CustomSource[]
  for (const value of sites) {
    if (sources.length >= MAX_SITES) break
    const row = configRow(value)
    if (row.searchable === 0 || row.searchable === '0' || row.searchable === false || !text(row.api)) continue
    try {
      const source = siteSource(row, scope, base, MAX_SITES - sources.length, parses, root)
      if (source.custom.type !== 3 && isNonVodCms(new URL(source.api))) continue
      if (!sources.some(item => item.key === source.key)) sources.push(source)
    } catch { /* Ignore unsupported sites in a mixed configuration. */ }
  }
  if (!sources.length && !children.length) {
    const repository = ['sites', 'urls', 'storeHouse', 'lives', 'parses', 'spider'].some(field => field in root)
    throw new Error(repository ? extra.customRouteUnsupported : extra.customRouteFormat)
  }
  return { name: text(root.name).slice(0, 80), children, sources }
}

export type RouteRead = (url: URL, options?: { signal?: AbortSignal; headers?: Record<string, string>; method?: 'GET' | 'POST'; body?: string }) => Promise<{ text: string; url: URL; status?: number; headers?: Record<string, string> }>
export class RouteHttpError extends Error {
  constructor(readonly status: number) { super(extra.customRouteNetwork) }
}
interface RouteStorage {
  read(): Promise<string | null> | string | null
  write(text: string): Promise<void> | void
}
type SavedRoutes = { builtInEnabled: boolean; routes: CustomRoute[]; pluginService?: string }
export interface RoutePool { builtInEnabled: boolean; sources: readonly CustomSource[]; signal: AbortSignal }

export function enabledSources(builtIn: readonly PlaySource[], pool?: RoutePool): PlaySource[] {
  return [...(pool?.builtInEnabled === false ? [] : builtIn.filter(source => source.enabled)), ...(pool?.sources ?? [])]
}

export function isCustomSource(source: PlaySource): source is CustomSource {
  return 'custom' in source
}

export function customMediaScope(source: PlaySource): string | undefined {
  return isCustomSource(source) ? source.key + ':' + sha256Hex(JSON.stringify(source.custom.headers)) : undefined
}

function sourceIdentity(source: CustomSource): string {
  const api = source.custom.type === 3 || source.custom.type === 4 ? source.api : cmsEndpoint(new URL(source.api)).href
  return JSON.stringify([api, source.custom.type, source.custom.headers, source.custom.parses ?? [], source.custom.plugin, source.custom.flags, source.custom.parserJar])
}

export function checkRoutePool(pool?: RoutePool): void {
  if (pool?.signal.aborted) throw new Error(extra.customRouteChanged)
}

function routeConfig(route: CustomRoute): string {
  if (route.url) return route.url
  if (route.configText !== undefined) return route.configText
  // Older imports kept the supported sites or child URLs without the pasted JSON.
  return JSON.stringify(route.children.length ? { urls: route.children } : {
    sites: route.sources.map(({ name, api, custom }) => ({
      name, api, type: custom.type, ...(Object.keys(custom.headers).length ? { headers: custom.headers } : {}),
    })),
  }, null, 2)
}

function mergeSources(groups: CustomSource[][]): CustomSource[] {
  const sources = new Map<string, CustomSource>()
  for (let index = 0; index < MAX_SITES; index++) {
    for (const group of groups) {
      const source = group[index]
      if (!source) continue
      const identity = sourceIdentity(source)
      if (!sources.has(identity)) sources.set(identity, source)
      if (sources.size >= MAX_SITES) return [...sources.values()]
    }
  }
  return [...sources.values()]
}

type ImportAddress = { address: URL; tryHttp: boolean }

function routeInput(input: string): ImportAddress[] {
  if (!looksLikeRouteAddress(input.trimStart().split(/\r|\n/, 1)[0]!.trim())) return []
  const lines = input.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean)
  const addresses = new Map<string, ImportAddress>()
  for (const line of lines) {
    const address = inputRouteAddress(line)
    const tryHttp = !/^https?:\/\//i.test(line) && !address.search
    const previous = addresses.get(address.href)
    addresses.set(address.href, { address, tryHttp: previous ? previous.tryHttp && tryHttp : tryHttp })
    if (addresses.size > MAX_ADDRESSES) throw new Error(extra.customRouteAddressLimit)
  }
  return [...addresses.values()]
}

function importReader(transport: RouteRead): RouteRead {
  const deadline = Date.now() + IMPORT_TIMEOUT
  const slots = Array.from({ length: REQUEST_CONCURRENCY }, () => Promise.resolve())
  let count = 0
  return (url, options) => {
    const index = count++ % slots.length
    const request = slots[index]!.then(async () => {
      const remaining = Math.min(REQUEST_TIMEOUT, deadline - Date.now())
      if (remaining <= 0) throw new Error(extra.customRouteNetwork)
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), remaining)
      try { return await transport(url, { ...options, signal: controller.signal }) }
      finally { clearTimeout(timeout) }
    })
    slots[index] = request.then(() => undefined, () => undefined)
    return request
  }
}

async function readConfig(address: URL, scope: string, read: RouteRead): Promise<ParsedRoute> {
  if (isNonVodCms(address)) throw new Error(extra.customRouteUnsupported)
  let problem = extra.customRouteNetwork as string
  let unusableCatalogue = false
  let unverifiedCatalogue = false
  const verified = new Set<string>()
  const identify = async (input: string, url: URL): Promise<ParsedRoute | undefined> => {
    if (isNonVodCms(url)) { unusableCatalogue = true; return undefined }
    const catalogue = await parseCustomCatalogue(input).catch(() => undefined)
    if (!catalogue?.identified) return undefined
    const source = siteSource({ type: catalogue.type, api: cmsEndpoint(url).href }, scope, undefined, MAX_SITES)
    if (verified.has(source.key)) return undefined
    verified.add(source.key)
    const title = catalogue.list.find(row => row.vod_name?.trim())?.vod_name
    const status = await checkSite(source, read, title)
    if (status !== 'supported') {
      if (status === 'unavailable') unverifiedCatalogue = true
      else unusableCatalogue = true
      return undefined
    }
    return { name: '', children: [], sources: [source] }
  }

  const first = await read(address).catch(() => undefined)
  if (first) {
    problem = extra.customRouteFormat
    let repository: ParsedRoute | undefined
    try { repository = parseRoute(await decodeTvBoxHex(first.text), scope, first.url.href) }
    catch (error) {
      if (error instanceof Error && error.message === extra.customRouteUnsupported) throw error
    }
    if (repository) {
      const sources = await checkSites(repository.sources, read)
      if (!sources.length && !repository.children.length) throw new Error(extra.customRouteUnsupported)
      return { ...repository, sources }
    }
    const direct = await identify(first.text, first.url)
    if (direct) return direct
  }

  const endpoint = cmsEndpoint(first?.url ?? address)
  const tryExactApi = /\.php(?:\/|$)|\/vod\/?$/i.test(endpoint.pathname)
  let advertised: URL[] = []
  if (first && !tryExactApi && /^\s*<(?:!doctype\s+html|html\b)/i.test(first.text)) {
    advertised = publishedCmsEndpoints(first.text, first.url)
    const help = !advertised.length && publishedCmsHelp(first.text, first.url)
    if (help) {
      const page = await read(help).catch(() => undefined)
      if (page?.url.origin === first.url.origin) advertised = publishedCmsEndpoints(page.text, page.url)
    }
  }
  const candidates = [...(tryExactApi ? [endpoint] : advertised), ...cmsFallbacks(endpoint)]
  const unique = new Map(candidates.map(candidate => [candidate.href, candidate]))
  for (const candidate of unique.values()) {
    const xml = /\/at\/xml(?:sea)?(?:\/|$)/i.test(candidate.pathname) || /^xml(?:sea)?$/i.test(candidate.searchParams.get('at') ?? '')
    const probe = catalogueRequest(candidate.href, xml ? 0 : 1, { pg: '1', pagesize: '1' })
    if (probe.href === address.href) continue
    const result = await read(probe).catch(() => undefined)
    if (!result) continue
    problem = extra.customRouteFormat
    // Keep filters supplied by the user, and leave the probe's page size behind.
    const resolved = new URL(result.url.href)
    const pageSize = candidate.searchParams.get('pagesize')
    if (pageSize === null) resolved.searchParams.delete('pagesize')
    else resolved.searchParams.set('pagesize', pageSize)
    const direct = await identify(result.text, resolved)
    if (direct) return direct
  }
  if (unusableCatalogue) throw new Error(extra.customRouteUnsupported)
  // The endpoint answered, so telling the viewer it could not be downloaded sends them looking
  // for a network fault that is not there; what failed is confirming it as a source.
  throw new Error(unverifiedCatalogue ? extra.customRouteUnverified : problem)
}

async function readInput({ address, tryHttp }: ImportAddress, scope: string, read: RouteRead): Promise<ParsedRoute> {
  try { return await readConfig(address, scope, read) }
  catch (error) {
    if (!tryHttp || !(error instanceof Error) || error.message !== extra.customRouteNetwork) throw error
    const fallback = new URL(address.href)
    fallback.protocol = 'http:'
    return readConfig(fallback, scope, read)
  }
}

async function checkSite(source: CustomSource, read: RouteRead, title = '电影'): Promise<'supported' | 'unsupported' | 'unavailable'> {
  if (source.custom.type === 3) return 'supported'
  const probe = catalogueRequest(source.api, source.custom.type, { wd: title.trim().slice(0, 64), pg: '1', pagesize: '1' })
  let response: Awaited<ReturnType<RouteRead>>
  try { response = await read(probe, { headers: source.custom.headers }) }
  catch (error) {
    // A temporary connection failure does not establish that a site does not serve VOD.
    return error instanceof RouteHttpError && [404, 410].includes(error.status) ? 'unsupported' : 'unavailable'
  }
  if (isNonVodCms(response.url)) return 'unsupported'
  const result = await parseCustomCatalogue(response.text).catch(() => undefined)
  if (result) return result.identified || result.empty ? 'supported' : 'unsupported'
  if (source.custom.type !== 4) return 'unsupported'
  // Some HTTP spiders return category metadata in place of an empty result.
  try {
    const classes = entries(configRow(JSON.parse(response.text)).class)
    if (classes.some(value => text(configRow(value).type_name) && configRow(value).type_id != null)) return 'supported'
  } catch { /* The body does not contain a catalogue. */ }
  return 'unsupported'
}

async function checkSites(sources: CustomSource[], read: RouteRead): Promise<CustomSource[]> {
  const checked = await Promise.all(sources.map(source => checkSite(source, read)))
  return sources.filter((_source, index) => checked[index] !== 'unsupported')
}

function restore(input: string | null): SavedRoutes {
  if (input === null) return { builtInEnabled: true, routes: [] }
  const raw = configRow(JSON.parse(input))
  if ((raw.version !== 1 && raw.version !== 2 && raw.version !== 3) || !Array.isArray(raw.routes) || raw.routes.length > MAX_ROUTES) {
    throw new Error(extra.customRouteRead)
  }
  const legacy = raw.version === 1
  const builtInEnabled = raw.builtInEnabled
  if (!legacy && typeof builtInEnabled !== 'boolean') throw new Error(extra.customRouteRead)
  const routes = raw.routes.map(value => {
    const row = configRow(value)
    if (typeof row.id !== 'string' || !/^[a-f0-9]{24}$/.test(row.id) || !text(row.name) ||
      !Array.isArray(row.sources) || row.sources.length > MAX_SITES || !Array.isArray(row.children) || row.children.length > MAX_CHILDREN) {
      throw new Error(extra.customRouteRead)
    }
    const url = typeof row.url === 'string' ? routeUrl(row.url).href : undefined
    const configText = !url && typeof row.configText === 'string' ? row.configText : undefined
    const childUrl = typeof row.childUrl === 'string' ? routeUrl(row.childUrl).href : undefined
    const children = row.children.map(value => {
      const child = configRow(value)
      const url = routeUrl(text(child.url))
      return { name: text(child.name).slice(0, 80) || url.hostname, url: url.href }
    })
    if (childUrl && !children.some(entry => entry.url === childUrl)) throw new Error(extra.customRouteRead)
    const restoreSource = (value: unknown, scope: string, index: number) => {
      const source = configRow(value)
      const custom = configRow(source.custom)
      const priority = raw.version === 3 && typeof source.priority === 'number' && Number.isInteger(source.priority) &&
        source.priority >= 1 && source.priority <= MAX_SITES ? source.priority : MAX_SITES - index
      const plugin = configRow(custom.plugin)
      const spec = configRow(plugin.spec)
      const parserSpec = configRow(configRow(custom.parserJar).spec)
      const parserJar = typeof parserSpec.url === 'string' ? parserSpec : spec
      return siteSource({ ...source, key: plugin.siteKey, type: custom.type, headers: custom.headers, ext: plugin.ext,
        jar: typeof spec.url === 'string' ? spec.url + (spec.md5 ? ';md5;' + spec.md5 : '') : undefined },
      scope, undefined, priority, configuredParses(custom.parses), { flags: custom.flags,
        spider: typeof parserJar.url === 'string' ? parserJar.url + (parserJar.md5 ? ';md5;' + parserJar.md5 : '') : undefined })
    }
    const id = row.id
    const oldChild = raw.version !== 3 && childUrl !== undefined
    const savedChild = oldChild ? row.sources : row.childSources ?? []
    if (!Array.isArray(savedChild) || savedChild.length > MAX_SITES || (savedChild.length && !childUrl)) throw new Error(extra.customRouteRead)
    const sources = oldChild ? [] : row.sources.map((value, index) => restoreSource(value, id, index))
    const childSources = savedChild.map((value, index) => restoreSource(value, childUrl!, index))
    const hasSources = sources.length > 0 || childSources.length > 0
    if (!children.length && !hasSources) throw new Error(extra.customRouteRead)
    if (!legacy && (typeof row.enabled !== 'boolean' || (row.enabled && !hasSources))) throw new Error(extra.customRouteRead)
    const enabled = legacy ? row.id === raw.activeId && hasSources : row.enabled === true
    return { id, name: text(row.name).slice(0, MAX_ROUTE_NAME), url, configText, children, childUrl, sources, childSources, enabled }
  })
  const pluginService = typeof raw.pluginService === 'string' && raw.pluginService ? raw.pluginService : undefined
  if (pluginService) parseTvBoxService(pluginService)
  return { builtInEnabled: legacy ? !routes.some(route => route.enabled) : builtInEnabled === true, routes, pluginService }
}

export class CustomRoutes implements Omit<CustomRoutesApi, 'builtInSources'> {
  private saved?: SavedRoutes
  private loading?: Promise<SavedRoutes>
  private queue: Promise<unknown> = Promise.resolve()
  private poolLifetime = new AbortController()
  private sources: CustomSource[] = []

  constructor(private readonly storage: RouteStorage, private readonly readUrl: RouteRead, readonly spiders?: LocalSpiders) {}

  async pluginService(): Promise<string | undefined> { return (await this.load()).pluginService }

  setPluginService(address: string): Promise<CustomRoutesSnapshot> {
    return this.change(async state => {
      const pluginService = address.trim() || undefined
      if (pluginService) parseTvBoxService(pluginService)
      return state.pluginService === pluginService ? state : { ...state, pluginService }
    })
  }

  async plugins(id: string): Promise<SpiderReview[]> {
    await this.queue
    const specs = this.pluginSpecs((await this.load()).routes.find(route => route.id === id))
    if (!this.spiders?.review && specs.length) throw new Error('TVBox 插件服务不可用')
    return Promise.all(specs.map(({ scope, spec }) => this.spiders!.review!(scope, spec)))
  }

  async approvePlugin(id: string, review: SpiderReview): Promise<void> {
    await this.queue
    const specs = this.pluginSpecs((await this.load()).routes.find(route => route.id === id))
    if (!this.spiders?.approve || !specs.some(item => item.scope === review.scope && item.spec.url === review.spec.url && item.spec.md5 === review.spec.md5)) {
      throw new Error('TVBox 插件已更新，请重新检查')
    }
    await this.spiders.approve(review)
    this.install(await this.load())
  }

  private pluginSpecs(route?: CustomRoute): { scope: string; spec: SpiderJarSpec }[] {
    if (!route) throw new Error(extra.customRouteMissing)
    const specs = new Map<string, { scope: string; spec: SpiderJarSpec }>()
    for (const source of [...route.sources, ...route.childSources]) {
      const plugin = source.custom.plugin
      if (plugin?.kind === 'jar' && plugin.spec) specs.set(JSON.stringify([plugin.scope, plugin.spec]), { scope: plugin.scope, spec: plugin.spec })
      const parserJar = source.custom.parserJar
      if (parserJar) specs.set(JSON.stringify([parserJar.scope, parserJar.spec]), parserJar)
    }
    return [...specs.values()]
  }

  async pool(): Promise<RoutePool> {
    await this.load().catch(() => undefined)
    await this.spiders?.configure?.(this.sources, this.poolLifetime.signal).catch(() => undefined)
    return { builtInEnabled: this.saved?.builtInEnabled ?? true, sources: this.sources, signal: this.poolLifetime.signal }
  }

  async get(): Promise<CustomRoutesSnapshot> {
    await this.queue
    return this.snapshot(await this.load())
  }

  async config(id: string): Promise<string> {
    await this.queue
    const state = await this.load()
    const route = state.routes.find(route => route.id === id)
    if (!route) throw new Error(extra.customRouteMissing)
    return routeConfig(route)
  }

  add(name: string, input: string): Promise<CustomRoutesSnapshot> {
    return this.save(name, input)
  }

  edit(id: string, name: string, input: string): Promise<CustomRoutesSnapshot> {
    return this.save(name, input, id)
  }

  private save(name: string, input: string, editingId?: string): Promise<CustomRoutesSnapshot> {
    return this.change(async state => {
      if (typeof name !== 'string' || name.length > MAX_ROUTE_NAME || typeof input !== 'string' || !input.trim() ||
        input.length > MAX_ROUTE_BYTES || new TextEncoder().encode(input).byteLength > MAX_ROUTE_BYTES) throw new Error(extra.customRouteFormat)
      const value = input.trim()
      // Registered before parsing: an address on the user's own network is what they chose to add.
      permitRouteSource(value)
      const addresses = routeInput(value)
      const address = addresses.length === 1 && !/[\r\n]/.test(value) && /^https?:\/\//i.test(value) ? addresses[0]!.address : undefined
      const config = addresses.length ? addresses.map(entry => entry.address.href).join('\n') : value
      const seed = sha256Hex(config).slice(0, 24)
      const duplicate = state.routes.find(route => {
        if (addresses.length) {
          if (route.url) return route.url === config
          if (!route.configText || !looksLikeRouteAddress(route.configText)) return false
          return routeInput(route.configText).map(entry => entry.address.href).join('\n') === config
        }
        if (route.configText !== undefined) return route.configText === value
        return route.id === seed || routeConfig(route) === config
      })
      const previous = editingId === undefined ? duplicate : state.routes.find(route => route.id === editingId)
      if (editingId !== undefined && !previous) throw new Error(extra.customRouteMissing)
      if (editingId !== undefined && duplicate && duplicate.id !== editingId) throw new Error(extra.customRouteDuplicate)
      if (!previous && state.routes.length >= MAX_ROUTES) throw new Error(extra.customRouteLimit)
      if (editingId !== undefined && previous && (value === routeConfig(previous) || address?.href === previous.url && previous.url !== undefined)) {
        const label = name.trim() || previous.name
        if (label === previous.name) return state
        return { ...state, routes: state.routes.map(route => route === previous ? { ...route, name: label } : route) }
      }
      let id = previous?.id ?? seed
      if (!previous) {
        for (let index = 1; state.routes.some(route => route.id === id); index++) {
          id = sha256Hex(seed + ':' + index).slice(0, 24)
        }
      }
      const read = importReader(this.readUrl)
      const parsed = await Promise.all(addresses.map(input => readInput(input, id, read)))
      if (!addresses.length) {
        const pasted = parseRoute(await decodeTvBoxHex(value), id)
        parsed.push({ ...pasted, sources: await checkSites(pasted.sources, read) })
      }
      const children = [...new Map(parsed.flatMap(part => part.children).map(child => [child.url, child])).values()].slice(0, MAX_CHILDREN)
      const sources = mergeSources(parsed.map(part => part.sources))
      if (!sources.length && !children.length) throw new Error(extra.customRouteUnsupported)
      let next: CustomRoute = {
        id,
        name: name.trim() || parsed.find(part => part.name)?.name || previous?.name || addresses[0]?.address.hostname || extra.customRouteImported,
        url: address?.href,
        configText: address ? undefined : value,
        enabled: previous?.enabled ?? false,
        children,
        sources,
        childSources: [],
      }
      const selected = next.children.find(child => child.url === previous?.childUrl)
      if (selected) next = await this.loadChild(next, selected.url, read)
      else if (next.enabled && children.length) next = await this.loadDefaultChild(next, read)
      return { ...state, routes: previous ? state.routes.map(route => route.id === id ? next : route) : [...state.routes, next] }
    })
  }

  setEnabled(id: string | null, enabled: boolean): Promise<CustomRoutesSnapshot> {
    return this.change(async state => {
      if (id === null) return state.builtInEnabled === enabled ? state : { ...state, builtInEnabled: enabled }
      const route = state.routes.find(route => route.id === id)
      if (!route) throw new Error(extra.customRouteMissing)
      if (route.enabled === enabled) return state
      const next = enabled && route.children.length && !route.childUrl ? await this.loadDefaultChild(route, importReader(this.readUrl)) : route
      return { ...state, routes: state.routes.map(entry => entry.id === id ? { ...next, enabled } : entry) }
    })
  }

  selectChild(id: string, childUrl: string): Promise<CustomRoutesSnapshot> {
    return this.change(async state => {
      const route = state.routes.find(route => route.id === id)
      if (!route?.children.some(child => child.url === childUrl)) throw new Error(extra.customRouteMissing)
      if (childUrl === route.childUrl && route.childSources.length) return state
      const next = await this.loadChild(route, childUrl, importReader(this.readUrl))
      return { ...state, routes: state.routes.map(entry => entry.id === id ? next : entry) }
    })
  }

  remove(id: string): Promise<CustomRoutesSnapshot> {
    return this.change(async state => ({
      ...state,
      routes: state.routes.filter(route => route.id !== id),
    }))
  }

  private load(): Promise<SavedRoutes> {
    if (this.saved) return Promise.resolve(this.saved)
    this.loading ??= Promise.resolve().then(() => this.storage.read()).then(value => {
      if (value) permitSavedAddresses(value)
      const saved = restore(value)
      this.install(saved)
      return saved
    })
      .catch(() => { throw new Error(extra.customRouteRead) }).finally(() => { this.loading = undefined })
    return this.loading
  }

  private install(next: SavedRoutes): void {
    for (const route of next.routes) {
      permitRouteSource(route.url)
      permitRouteSource(route.configText)
    }
    const enabled = next.routes.flatMap(route => route.enabled ? mergeSources([route.sources, route.childSources]) : [])
    const seen = new Set<string>()
    const sources = enabled.filter(source => {
      const identity = sourceIdentity(source)
      if (seen.has(identity)) return false
      seen.add(identity)
      return true
    })
    const changed = (this.saved?.builtInEnabled ?? true) !== next.builtInEnabled ||
      sources.length !== this.sources.length || sources.some((source, index) => source !== this.sources[index])
    this.saved = next
    if (changed) {
      this.sources = sources
      const previousLifetime = this.poolLifetime
      this.poolLifetime = new AbortController()
      previousLifetime.abort()
    }
  }

  private async loadDefaultChild(route: CustomRoute, read: RouteRead): Promise<CustomRoute> {
    const unsupported = new Set<string>()
    let networkFailure = false
    for (const { url } of route.children) {
      try {
        const next = await this.loadChild(route, url, read)
        return { ...next, children: next.children.filter(child => !unsupported.has(child.url)) }
      } catch (error) {
        if (error instanceof Error && (error.message === extra.customRouteNetwork || error.message === extra.customRouteUnverified)) networkFailure = true
        else unsupported.add(url)
      }
    }
    if (route.sources.length) return { ...route, children: route.children.filter(child => !unsupported.has(child.url)) }
    throw new Error(networkFailure ? extra.customRouteNetwork : extra.customRouteUnsupported)
  }

  private async loadChild(route: CustomRoute, childUrl: string, read: RouteRead): Promise<CustomRoute> {
    const loaded = await readConfig(routeUrl(childUrl), childUrl, read)
    const childSources = loaded.sources
    if (!childSources.length) throw new Error(extra.customRouteUnsupported)
    return { ...route, childUrl, childSources }
  }

  private change(update: (state: SavedRoutes) => Promise<SavedRoutes>): Promise<CustomRoutesSnapshot> {
    const operation = this.queue.then(async () => {
      const previous = await this.load()
      const next = await update(previous)
      if (next !== previous) {
        const encoded = JSON.stringify({ version: 3, ...next })
        if (new TextEncoder().encode(encoded).byteLength > MAX_SAVED_BYTES) throw new Error(extra.customRouteStorageLimit)
        try { await this.storage.write(encoded) }
        catch { throw new Error(extra.saveError) }
        this.install(next)
      }
      return this.snapshot(next)
    })
    this.queue = operation.catch(() => {})
    return operation
  }

  private snapshot(state: SavedRoutes): CustomRoutesSnapshot {
    return { builtInEnabled: state.builtInEnabled, pluginService: state.pluginService, routes: state.routes.map(({ id, name, enabled, childUrl, children }) => ({
      id, name, enabled, childUrl, children: children.map(child => ({ ...child })),
    })) }
  }
}
