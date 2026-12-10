// The TV build matches full pinyin as well as initials, so its bundled index carries one
// extra column: per-character readings joined by '|', with alternatives inside a character
// joined by ','. Desktop keeps the v1 file — it matches initials only and never ships this
// column — so the two bundled copies are deliberately not byte-identical.
import { polyphonic } from 'pinyin-pro';

const V1_HEADER = '# Lumi title index v1';
export const TV_HEADER = '# Lumi title index v2';

const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g;

function titleCharacters(title: string): string[] {
  return Array.from(title.normalize('NFKC').replace(INVISIBLE, '').replace(/[^\p{L}\p{N}]/gu, ''));
}

/** ü is written v, the spelling a remote keyboard can actually produce. */
function syllable(character: string): string | undefined {
  const ascii = character.toLowerCase();
  if (/^[a-z0-9]$/.test(ascii)) return ascii;
  const raw = polyphonic(character, { pattern: 'full', type: 'array', toneType: 'none' })[0] ?? [];
  const options = [...new Set(raw.map(value => value.toLowerCase().replace(/ü/g, 'v')).filter(value => /^[a-z0-9]+$/.test(value)))];
  return options.length ? options.join(',') : undefined;
}

/**
 * One reading group per character the initials column counts, so a matched syllable index is
 * also a character offset. A title with an unreadable character loses full-pinyin matching but
 * keeps its initials, which is what an empty column means to the reader.
 */
function fullColumn(title: string): string {
  const groups: string[] = [];
  for (const character of titleCharacters(title)) {
    const reading = syllable(character);
    if (!reading) return '';
    groups.push(reading);
  }
  return groups.join('|');
}

export function tvTitleVocabulary(titles: string, generatedAt?: string): string {
  const lines = titles.replace(/\r\n?/g, '\n').split('\n');
  if (lines[0] !== V1_HEADER) throw new Error(`Unexpected title index format: ${lines[0] ?? '<empty>'}`);
  const stamp = generatedAt ?? lines[1]?.replace(/^# /, '') ?? '';
  const body = lines.slice(2).flatMap(line => {
    const [key, variants, title] = line.split('\t');
    if (!key || !title || !/^[a-z0-9]{2,160}$/.test(key)) return [];
    return [`${key}\t${variants ?? ''}\t${fullColumn(title)}\t${title}`];
  });
  if (body.length < 20_000) throw new Error('Refusing to ship a title index this small');
  return `${TV_HEADER}\n# ${stamp}\n${body.join('\n')}\n`;
}
