// Finding the links in a message.
//
// The text is whatever a member typed, so this decides what may become an
// anchor, and it is narrow on purpose: http and https only, never a scheme
// that runs something (`javascript:`, `data:`) or opens another application.
// The text shown is always the text sent; nothing in a message can give a link
// a label of its own.

export type FoundLink = {
  /** Offsets into the text, `end` exclusive. */
  start: number;
  end: number;
  /** The normalised address. Always http: or https:. */
  href: string;
};

/** Longer than any address somebody means to send, and a bound on the work. */
const MAX_LINK_LENGTH = 2048;

/** More than this in one message is a list, and the rest stays text. */
const MAX_LINKS = 50;

// An address ends at whitespace, a quote or an angle bracket, and at any
// invisible or direction-changing character: one of those inside a link makes
// it read as a different address from the one it opens.
const CANDIDATE =
  /(?:https?:\/\/|www\.)[^\s<>"\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]+/giu;

const CLOSERS: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

function count(text: string, character: string): number {
  return text.split(character).length - 1;
}

/** Drops the sentence's punctuation from the end, keeping a bracket the
 *  address itself opened (`/wiki/Wherry_(boat)`). */
function trimTrailing(candidate: string): string {
  let text = candidate;
  for (;;) {
    const last = text.at(-1);
    if (last === undefined) return text;
    const opener = CLOSERS[last];
    const drop =
      opener === undefined
        ? /[.,!?:;'*_~`’”…]/u.test(last)
        : count(text, last) > count(text, opener);
    if (!drop) return text;
    text = text.slice(0, -1);
  }
}

/** The address a piece of text opens, or null when it should stay text. */
export function safeHref(text: string): string | null {
  if (text.length > MAX_LINK_LENGTH) return null;
  const absolute = /^www\./iu.test(text) ? `https://${text}` : text;
  let url: URL;
  try {
    url = new URL(absolute);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  // `https://bank.example@evil.example` opens evil.example. Nobody sends a
  // password in a link on purpose, so the whole shape stays text.
  if (url.username !== "" || url.password !== "") return null;
  if (url.hostname === "") return null;
  return url.href;
}

export function findLinks(text: string): FoundLink[] {
  const found: FoundLink[] = [];
  for (const match of text.matchAll(CANDIDATE)) {
    const start = match.index;
    // Mid-word (`xhttps://…`, `awww.nice`) is not the start of an address.
    if (start > 0 && /[\p{L}\p{N}_@/.-]/u.test(text.charAt(start - 1))) continue;
    // Before the trimming, whose cost is the square of the length: a crafted
    // 40,000 brackets held a reader's page for seven seconds.
    if (match[0].length > MAX_LINK_LENGTH) continue;
    const shown = trimTrailing(match[0]);
    const href = safeHref(shown);
    if (href === null) continue;
    found.push({ start, end: start + shown.length, href });
    if (found.length === MAX_LINKS) break;
  }
  return found;
}

/**
 * The host an address really goes to, for showing beside it. `URL` spells an
 * internationalised name in punycode, which is the honest form: a lookalike
 * letter reads as `xn--…` instead of as the site it imitates.
 */
export function linkHost(href: string): string {
  try {
    return new URL(href).hostname.replace(/^www\./u, "");
  } catch {
    return "";
  }
}
