import {
  DANMU_AREAS,
  DANMU_COLOR_MODES,
  DANMU_MAX_BLOCK_WORD_LENGTH,
  DANMU_MAX_BLOCK_WORDS,
  DANMU_SPEEDS,
  DEFAULT_SETTINGS,
  QUALITIES,
  SPEEDS,
} from '../contract/constants'
import type { HistoryEntry, Settings, UserState } from '../contract/types'
import type { StateAction } from './api'

// 豆瓣条目是 db-<数字>；短剧条目来自片源，是 sd-<片源>-<数字>；直接搜片源得到的条目是
// sf-<片源>_<片源自己的 vod_id>，vid 不一定是数字，所以那一段放宽到 id 常见字符。
const idPattern = /^(?:db-\d{1,16}|sd-[a-z0-9]{1,32}-\d{1,20}|sf-[a-z0-9-]{1,32}_[\w.-]{1,96})$/

export function validId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !idPattern.test(value)) throw new Error('INVALID_INPUT')
}

const finite = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max

export function validateHistory(value: unknown, maxTime = Date.now() + 60_000): HistoryEntry {
  if (!value || typeof value !== 'object') throw new Error('INVALID_INPUT')
  const e = value as HistoryEntry
  validId(e.id)
  if (
    !Number.isInteger(e.episode) ||
    !finite(e.episode, 1, 100000) ||
    !finite(e.duration, 0, 604800) ||
    !finite(e.position, 0, e.duration) ||
    !finite(e.at, 0, maxTime)
  ) {
    throw new Error('INVALID_INPUT')
  }
  if (e.episodeKey !== undefined && (typeof e.episodeKey !== 'string' || !/^[a-f0-9]{64}$/.test(e.episodeKey))) {
    throw new Error('INVALID_INPUT')
  }
  return {
    id: e.id,
    episode: e.episode,
    position: e.position,
    duration: e.duration,
    at: e.at,
    ...(e.episodeKey ? { episodeKey: e.episodeKey } : {}),
  }
}

function normalizeBlockWordsPatch(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > DANMU_MAX_BLOCK_WORDS) return null
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') return null
    const word = item.trim()
    if (!word || word.length > DANMU_MAX_BLOCK_WORD_LENGTH) return null
    const key = word.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(word)
  }
  return out
}

function settingsPatch(value: unknown): Partial<Settings> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_INPUT')
  const result: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(value)) {
    if (key === 'danmuBlockWords') {
      const normalized = normalizeBlockWordsPatch(field)
      if (!normalized) throw new Error('INVALID_INPUT')
      result[key] = normalized
      continue
    }
    const valid = ['autoNext', 'skipIntro', 'muted', 'danmuEnabled', 'directSourceSearch', 'netmeter', 'hongguoExperimental'].includes(key)
      ? typeof field === 'boolean'
      : key === 'volume'
        ? finite(field, 0, 1)
        : key === 'danmuOpacity'
          ? finite(field, 0.2, 1)
          : key === 'danmuFontSize'
            ? finite(field, 14, 36) && Number.isInteger(field)
            : key === 'danmuArea'
              ? (DANMU_AREAS as readonly number[]).includes(field as number)
              : key === 'danmuSpeed'
                ? (DANMU_SPEEDS as readonly number[]).includes(field as number)
                : key === 'danmuColorMode'
                  ? (DANMU_COLOR_MODES as readonly string[]).includes(field as string)
                  : key === 'speed'
                    ? SPEEDS.includes(field as Settings['speed'])
                    : key === 'quality'
                      ? QUALITIES.includes(field as Settings['quality'])
                      : false
    if (!valid) throw new Error('INVALID_INPUT')
    result[key] = field
  }
  return result
}

function loadSettings(value: unknown): Partial<Settings> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result: Partial<Settings> = {}
  for (const [key, field] of Object.entries(value)) {
    try {
      Object.assign(result, settingsPatch({ [key]: field }))
    } catch {
      /* Unknown or invalid values keep the default. */
    }
  }
  return result
}

export function initialUserState(): UserState {
  return { favorites: [], history: [], searches: [], settings: { ...DEFAULT_SETTINGS } }
}

export function parseUserState(text: string): UserState {
  const saved = JSON.parse(text) as UserState
  if (!saved || !Array.isArray(saved.favorites) || !Array.isArray(saved.history) || !Array.isArray(saved.searches)) {
    throw new Error('STATE_CORRUPT')
  }
  saved.favorites.forEach(validId)
  const history = saved.history
    .flatMap(entry => {
      try {
        return [validateHistory(entry, Number.MAX_SAFE_INTEGER)]
      } catch {
        return []
      }
    })
    .slice(0, 10000)
  const settings = loadSettings(saved.settings)
  return {
    favorites: [...new Set(saved.favorites)].slice(0, 10000),
    history,
    searches: saved.searches.filter(q => typeof q === 'string' && q.length <= 200).slice(0, 8),
    settings: { ...DEFAULT_SETTINGS, ...settings },
  }
}

export function reduceUser(state: UserState, action: StateAction): UserState {
  if (!action || typeof action !== 'object') throw new Error('INVALID_INPUT')
  switch (action.type) {
    case 'favorite': {
      validId(action.id)
      return {
        ...state,
        favorites: state.favorites.includes(action.id)
          ? state.favorites.filter(id => id !== action.id)
          : [action.id, ...state.favorites].slice(0, 10000),
      }
    }
    case 'favorite:remove':
      validId(action.id)
      return { ...state, favorites: state.favorites.filter(id => id !== action.id) }
    case 'history:record':
    case 'history:restore': {
      const entry = validateHistory(action.entry, action.type === 'history:restore' ? Number.MAX_SAFE_INTEGER : undefined)
      return {
        ...state,
        history: [entry, ...state.history.filter(h => h.id !== entry.id)]
          .sort((a, b) => b.at - a.at)
          .slice(0, 10000),
      }
    }
    case 'history:remove':
      validId(action.id)
      return { ...state, history: state.history.filter(h => h.id !== action.id) }
    case 'history:clear':
      return { ...state, history: [] }
    case 'search:add': {
      if (typeof action.query !== 'string' || action.query.length > 200) throw new Error('INVALID_INPUT')
      const query = action.query.trim()
      return query ? { ...state, searches: [query, ...state.searches.filter(q => q !== query)].slice(0, 8) } : state
    }
    case 'search:clear':
      return { ...state, searches: [] }
    case 'settings':
      return { ...state, settings: { ...state.settings, ...settingsPatch(action.patch) } }
    default:
      throw new Error('INVALID_INPUT')
  }
}
