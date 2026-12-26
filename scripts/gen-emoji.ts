// Writes src/ui/emoji-data.json from emojibase-data. Run after bumping that
// package: `pnpm gen:emoji`. emoji-catalog.test.ts fails while the two differ.

import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { trimCatalog, type CompactEmoji } from "../src/ui/emoji-catalog";

const source = createRequire(import.meta.url).resolve("emojibase-data/en/compact.json");
const rows = trimCatalog(JSON.parse(readFileSync(source, "utf8")) as CompactEmoji[]);
writeFileSync(
  new URL("../src/ui/emoji-data.json", import.meta.url),
  `${JSON.stringify(rows)}\n`,
);
console.log(`${rows.length} emoji written`);
