const mediaExtension = /\.(?:mp4|mkv|avi|ts|flv|mov|wmv|rmvb|webm|m3u8)(?:\s*[【\[(（][\s\S]*)?$/i
const sizeTag = /[【\[(（]\s*\d+(?:\.\d+)?\s*[KMGT]i?B?\s*[】\])）]/gi
const metadataTag = /[【\[(（][^】\])）]*[】\])）]\s*$/
const resolutions = new Set([360, 480, 540, 720, 1080, 1440, 2160, 4320])

/** File names carry episode numbers alongside size, year and resolution metadata. */
export function tvBoxEpisodeNumber(title: string): number | undefined {
  const raw = title.trim()
  const strict = /^(?:第)?0*(\d+)(?:集|期|话|回)?(?:已?完结|大结局|完)?$/.exec(raw) ?? /^(?:EP|E)0*(\d+)$/i.exec(raw)
  if (strict) return Number(strict[1]) || undefined
  const file = mediaExtension.test(raw)
  let clean = raw.replace(sizeTag, '').replace(mediaExtension, '').trim()
  if (file) {
    while (metadataTag.test(clean)) clean = clean.replace(metadataTag, '').trim()
    clean = clean.replace(/\s+(?:[2-8]K|2160P|1080P|720P|HDR\w*|DV)$/i, '').trim()
  }
  const explicit = /S\d{1,2}\s*E(\d{1,4})(?!\d)/i.exec(clean)
    ?? /第\s*(\d{1,4})\s*[集话期](?!\s*[上下中])/.exec(clean)
    ?? /(?:^|[\s._\-\[(（【])(?:EP?|E)(\d{1,4})(?=[\s._\-\])）】]|$)/i.exec(clean)
  const tail = explicit ?? (file ? /(?:^|[\s._\-\[(（【])(\d{1,4})$/.exec(clean) : null)
  const number = tail ? Number(tail[1]) : 0
  return number >= 1 && number <= 9999 && (explicit || (number < 1900 || number > 2099) && !resolutions.has(number)) ? number : undefined
}
