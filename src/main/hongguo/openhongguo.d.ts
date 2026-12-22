/**
 * openhongguo Node 绑定的最小类型声明（LumiTV 只用到分集和播放取址）。
 * 源码来自 github.com/beilunyang/openhongguo 的 Node 绑定，见同目录 README.md。
 */
export class OpenhongguoError extends Error {
  code: string
  retryable: boolean
  retryAfterMs: number
}

export interface Page<T> {
  items: T[]
  cursor?: string
  has_more?: boolean
}

export interface Episode {
  id: string
  series_id: string
  number: number
  title?: string
  playable: boolean
  vertical?: boolean
  cover_url?: string
}

export interface Stream {
  definition?: string
  quality?: string
  codec?: string
  width?: number
  height?: number
  bitrate?: number
  size?: number
  url?: string
  backup_url?: string
  hls?: boolean
  dash?: boolean
  protected: boolean
  encryption?: string
}

export interface Playback {
  episode_id: string
  video_id?: string
  media_type?: string
  duration_seconds?: number
  expires_at?: number
  protected: boolean
  streams: Stream[]
}

export interface ContentKey {
  key: string
  version?: string
}

export interface PlaybackResult {
  playback: Playback
  contentKey?: ContentKey
  contentKeyError?: { code: string; message: string }
}

export interface ClientOptions {
  profile?: string
  timeoutMs?: number
  log?: (line: string) => void
  retryAttempts?: number
  deviceResets?: number
}

export interface Client {
  listEpisodes(seriesId: string, options?: { cursor?: string }): Promise<Page<Episode>>
  resolvePlayback(episodeId: string): Promise<PlaybackResult>
  resetDevice(): Promise<void>
}

export function createClient(options?: ClientOptions): Promise<Client>
