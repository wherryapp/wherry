// The reaction picker's decisions: what is in the catalogue, what a search
// finds, what was used lately and in which skin tone.
//
// The catalogue is emoji-data.json, trimmed from emojibase-data's English
// compact set by `trimCatalog` below (`pnpm gen:emoji`). That set is 550 KB,
// mostly codepoints, orderings and a full record for every skin tone; the
// picker reads none of it, and the trimmed file is under a third the size.

/** [group, emoji, name, search words, the five skin tones if it has them] */
export type EmojiRow =
  | readonly [number, string, string, string]
  | readonly [number, string, string, string, readonly string[]];

/** As much of emojibase's compact record as the trim reads. */
export interface CompactEmoji {
  group?: number;
  order?: number;
  unicode: string;
  hexcode?: string;
  label: string;
  tags?: string[];
  skins?: { unicode: string }[];
}

/** The longest reaction `decodeOp` (api/payload.ts) accepts, in UTF-16 units. */
export const MAX_REACTION_UNITS = 32;

/** emojibase's "component" group: bare skin-tone and hair pieces. */
const COMPONENT_GROUP = 2;

export const CATEGORIES: readonly { group: number; name: string; icon: string }[] = [
  { group: 0, name: "Smileys", icon: "😀" },
  { group: 1, name: "People", icon: "👋" },
  { group: 3, name: "Animals and nature", icon: "🐻" },
  { group: 4, name: "Food and drink", icon: "🍔" },
  { group: 5, name: "Travel and places", icon: "🚗" },
  { group: 6, name: "Activities", icon: "⚽" },
  { group: 7, name: "Objects", icon: "💡" },
  { group: 8, name: "Symbols", icon: "❤️" },
  { group: 9, name: "Flags", icon: "🏁" },
];

/** 0 is the plain yellow; 1 to 5 are light to dark. */
export const TONES = [0, 1, 2, 3, 4, 5] as const;
export type Tone = (typeof TONES)[number];

const MODIFIER = /[\u{1F3FB}-\u{1F3FF}]/gu;

/** The five single-tone forms, light to dark. The two-person emoji also have
 *  mixed pairs, which the picker's one tone choice has no way to ask for. */
function uniformTones(skins: readonly { unicode: string }[]): string[] | null {
  const tones: string[] = [];
  for (let tone = 0; tone < 5; tone++) {
    const modifier = String.fromCodePoint(0x1f3fb + tone);
    const skin = skins.find((candidate) => {
      const found = candidate.unicode.match(MODIFIER);
      return found !== null && found.every((one) => one === modifier);
    });
    if (!skin || skin.unicode.length > MAX_REACTION_UNITS) return null;
    tones.push(skin.unicode);
  }
  return tones;
}

/**
 * The newest Emoji version offered. Later ones draw as an empty box on systems
 * a year or two old, the sender's or the reader's: "cracking face" (18) had no
 * picture on this project's own macOS 27.
 */
const NEWEST_VERSION = 16;

/** The hexcodes too new to offer, from emojibase's versions/emoji.json. */
export function tooNew(versions: Readonly<Record<string, readonly string[]>>): Set<string> {
  return new Set(
    Object.entries(versions).flatMap(([version, codes]) =>
      Number(version) > NEWEST_VERSION ? codes : [],
    ),
  );
}

export function trimCatalog(
  source: readonly CompactEmoji[],
  skip: ReadonlySet<string> = new Set(),
): EmojiRow[] {
  return source
    .filter(
      (entry) =>
        // No group: the regional-indicator letters.
        entry.group !== undefined &&
        entry.group !== COMPONENT_GROUP &&
        !(entry.hexcode !== undefined && skip.has(entry.hexcode)) &&
        entry.unicode.length <= MAX_REACTION_UNITS,
    )
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((entry): EmojiRow => {
      const group = entry.group!;
      const words = (entry.tags ?? []).join(" ");
      const tones = entry.skins ? uniformTones(entry.skins) : null;
      return tones === null
        ? [group, entry.unicode, entry.label, words]
        : [group, entry.unicode, entry.label, words, tones];
    });
}

export function withTone(row: EmojiRow, tone: Tone): string {
  return tone === 0 ? row[1] : (row[4]?.[tone - 1] ?? row[1]);
}

/** The name of an emoji, in any of its tones: what a button is called. */
export function emojiNames(rows: readonly EmojiRow[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const row of rows) {
    names.set(row[1], row[2]);
    for (const toned of row[4] ?? []) names.set(toned, row[2]);
  }
  return names;
}

function words(text: string): string[] {
  return text.toLowerCase().split(/[\s:,_()]+/u).filter(Boolean);
}

/**
 * Every typed word must begin some word of the name or its tags: "cat" finds
 * the cats and not "vacation". Exact names first, then names beginning with
 * the query, then the rest, each in the catalogue's own order.
 */
export function searchEmoji(
  rows: readonly EmojiRow[],
  query: string,
): EmojiRow[] {
  const typed = query.trim().toLowerCase();
  const terms = words(typed);
  if (terms.length === 0) return [];
  const ranked: { row: EmojiRow; rank: number }[] = [];
  for (const row of rows) {
    const name = row[2].toLowerCase();
    const have = [...words(name), ...words(row[3])];
    if (!terms.every((term) => have.some((word) => word.startsWith(term)))) {
      continue;
    }
    const rank = name === typed ? 0 : name.startsWith(typed) ? 1 : 2;
    ranked.push({ row, rank });
  }
  return ranked.sort((a, b) => a.rank - b.rank).map((entry) => entry.row);
}

export const RECENT_CAP = 24;

/** What localStorage held, or nothing if it is not a list of emoji. */
export function parseRecents(raw: string | null): string[] {
  if (raw === null) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value
      .filter(
        (item): item is string =>
          typeof item === "string" &&
          item.length > 0 &&
          item.length <= MAX_REACTION_UNITS,
      )
      .slice(0, RECENT_CAP);
  } catch {
    return [];
  }
}

export function addRecent(list: readonly string[], emoji: string): string[] {
  return [emoji, ...list.filter((item) => item !== emoji)].slice(0, RECENT_CAP);
}

export function parseTone(raw: string | null): Tone {
  return TONES.find((tone) => String(tone) === raw) ?? 0;
}

/**
 * Where an arrow key moves within a grid of `count` cells, or null when the
 * key is not one the grid uses. A move off the edge stays put.
 */
export function gridMove(
  index: number,
  key: string,
  columns: number,
  count: number,
): number | null {
  const step =
    key === "ArrowLeft"
      ? -1
      : key === "ArrowRight"
        ? 1
        : key === "ArrowUp"
          ? -columns
          : key === "ArrowDown"
            ? columns
            : key === "Home"
              ? -index
              : key === "End"
                ? count - 1 - index
                : null;
  if (step === null) return null;
  const next = index + step;
  return next < 0 || next >= count ? index : next;
}
