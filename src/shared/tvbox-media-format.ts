/** TVBox can return signed media addresses without a filename extension. */
export function tvBoxMediaFormat(address: URL, type?: string, head = ''): 'hls' | 'mp4' | undefined {
  const mime = type?.split(';')[0]?.trim().toLowerCase()
  if (/\.m3u8$/i.test(address.pathname) || ['hls', 'm3u8', 'application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl'].includes(mime ?? '') || head.trimStart().startsWith('#EXTM3U')) return 'hls'
  if (/\.mp4$/i.test(address.pathname) || mime === 'mp4' || mime === 'video/mp4' || head.slice(4, 8) === 'ftyp') return 'mp4'
  return undefined
}
