import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { decodeContent, encodeOp } from "../api/payload";
import {
  addRecent,
  CATEGORIES,
  gridMove,
  MAX_REACTION_UNITS,
  parseRecents,
  parseTone,
  RECENT_CAP,
  searchEmoji,
  tooNew,
  trimCatalog,
  withTone,
  type CompactEmoji,
  type EmojiRow,
} from "./emoji-catalog";
import { QUICK_REACTIONS } from "./quick-reactions";

const rows = JSON.parse(
  readFileSync(new URL("./emoji-data.json", import.meta.url), "utf8"),
) as EmojiRow[];
const all = rows.flatMap((row) => [row[1], ...(row[4] ?? [])]);

test("the committed catalogue is what the package trims to", () => {
  const read = (path: string): unknown =>
    JSON.parse(readFileSync(createRequire(import.meta.url).resolve(`emojibase-data/${path}`), "utf8"));
  const skip = tooNew(read("versions/emoji.json") as Record<string, string[]>);
  assert.deepEqual(rows, trimCatalog(read("en/compact.json") as CompactEmoji[], skip), "run pnpm gen:emoji");
  assert.ok(!rows.some((row) => row[2] === "cracking face"));
});

test("every emoji offered survives the round trip as a reaction", () => {
  assert.ok(all.length > 3000);
  for (const emoji of all) {
    assert.ok(emoji.length <= MAX_REACTION_UNITS, emoji);
    const op = decodeContent(encodeOp({ kind: "reaction", target: "t", emoji }));
    assert.deepEqual(op, { kind: "reaction", target: "t", emoji });
  }
});

test("no components, no lone letters, every row in a category", () => {
  const groups = new Set(CATEGORIES.map((category) => category.group));
  assert.ok(rows.every((row) => groups.has(row[0])));
  assert.ok(!all.includes("\u{1F3FB}"));
  assert.ok(!all.includes("\u{1F1E6}"));
});

test("the quick reactions are spelled as the catalogue spells them", () => {
  for (const emoji of QUICK_REACTIONS) assert.ok(all.includes(emoji), emoji);
});

test("an over-long emoji is left out", () => {
  const long = { group: 0, unicode: "x".repeat(33), label: "long" };
  assert.deepEqual(trimCatalog([long]), []);
});

test("tones apply only where the emoji has them", () => {
  const thumb = rows.find((row) => row[2] === "thumbs up")!;
  assert.equal(withTone(thumb, 0), "👍");
  assert.equal(withTone(thumb, 5), "👍🏿");
  const rocket = rows.find((row) => row[2] === "rocket")!;
  assert.equal(withTone(rocket, 3), "🚀");
});

test("search matches the starts of words, best names first", () => {
  assert.equal(searchEmoji(rows, "thumbs up")[0]?.[1], "👍");
  assert.equal(searchEmoji(rows, "  Rocket ")[0]?.[1], "🚀");
  const cats = searchEmoji(rows, "cat").map((row) => row[2]);
  assert.ok(cats.includes("cat face"));
  assert.ok(!cats.includes("beach with umbrella"));
  assert.deepEqual(searchEmoji(rows, "   "), []);
  assert.deepEqual(searchEmoji(rows, "zzzzz"), []);
});

test("recents are newest first, once each, capped", () => {
  assert.deepEqual(addRecent(["a", "b"], "b"), ["b", "a"]);
  const full = Array.from({ length: RECENT_CAP }, (_, i) => `e${i}`);
  assert.equal(addRecent(full, "new").length, RECENT_CAP);
  assert.equal(addRecent(full, "new")[0], "new");
});

test("stored values that are not what was written are ignored", () => {
  assert.deepEqual(parseRecents(null), []);
  assert.deepEqual(parseRecents("{"), []);
  assert.deepEqual(parseRecents('{"a":1}'), []);
  assert.deepEqual(parseRecents(JSON.stringify(["👍", 4, "", "x".repeat(33)])), ["👍"]);
  assert.equal(parseTone("3"), 3);
  assert.equal(parseTone("9"), 0);
  assert.equal(parseTone(null), 0);
});

test("arrows move through the grid and stop at its edges", () => {
  assert.equal(gridMove(0, "ArrowRight", 8, 20), 1);
  assert.equal(gridMove(0, "ArrowLeft", 8, 20), 0);
  assert.equal(gridMove(2, "ArrowDown", 8, 20), 10);
  assert.equal(gridMove(15, "ArrowDown", 8, 20), 15);
  assert.equal(gridMove(5, "End", 8, 20), 19);
  assert.equal(gridMove(5, "Tab", 8, 20), null);
});
