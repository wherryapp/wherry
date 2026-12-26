// What a message's text is made of, for drawing: plain runs, the @Name of
// somebody it mentions, and links.
//
// Links are found first and mentions only in the text between them: an
// address may hold an "@Name" (`/@Connor`), and splitting it there would cut
// the link in two. The pieces always join back to exactly the text sent.

import { findLinks } from "./links";

export type Segment =
  | { kind: "text"; text: string }
  | { kind: "mention"; text: string }
  | { kind: "link"; text: string; href: string };

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function splitMessage(
  text: string,
  mentionNames: readonly string[],
): Segment[] {
  const segments: Segment[] = [];
  // Longest first, so "@Alice" is not read as "@Al" followed by "ice".
  const mention =
    mentionNames.length === 0
      ? null
      : new RegExp(
          `(${[...mentionNames]
            .sort((a, b) => b.length - a.length)
            .map((name) => `@${escapeRegex(name)}`)
            .join("|")})`,
          "g",
        );

  const addBetween = (run: string): void => {
    if (run === "") return;
    // split with one capture group alternates: text, match, text, ...
    const parts = mention === null ? [run] : run.split(mention);
    parts.forEach((part, index) => {
      if (part === "") return;
      segments.push({ kind: index % 2 === 1 ? "mention" : "text", text: part });
    });
  };

  let at = 0;
  for (const link of findLinks(text)) {
    addBetween(text.slice(at, link.start));
    segments.push({
      kind: "link",
      text: text.slice(link.start, link.end),
      href: link.href,
    });
    at = link.end;
  }
  addBetween(text.slice(at));
  return segments;
}
