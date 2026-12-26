// Writes src/ui/emoji-data.json from emojibase-data. Run after bumping that
// package: `pnpm gen:emoji`. emoji-catalog.test.ts fails while the two differ.

import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tooNew, trimCatalog, type CompactEmoji } from "../src/ui/emoji-catalog";

const read = (path: string): unknown =>
  JSON.parse(readFileSync(createRequire(import.meta.url).resolve(`emojibase-data/${path}`), "utf8"));
const rows = trimCatalog(
  read("en/compact.json") as CompactEmoji[],
  tooNew(read("versions/emoji.json") as Record<string, string[]>),
);
writeFileSync(
  new URL("../src/ui/emoji-data.json", import.meta.url),
  `${JSON.stringify(rows)}\n`,
);
console.log(`${rows.length} emoji written`);
