import assert from "node:assert/strict";
import { test } from "node:test";
import { splitMessage } from "./message-split";

const joined = (text: string, names: string[] = []): string =>
  splitMessage(text, names)
    .map((segment) => segment.text)
    .join("");

test("plain text is one run", () => {
  assert.deepEqual(splitMessage("hello", []), [{ kind: "text", text: "hello" }]);
});

test("links and mentions, shown exactly as sent", () => {
  const text = "@Ann see www.Example.com/a, then\n@Ann again";
  assert.deepEqual(
    splitMessage(text, ["Ann"]).map((s) => [s.kind, s.text]),
    [
      ["mention", "@Ann"],
      ["text", " see "],
      ["link", "www.Example.com/a"],
      ["text", ", then\n"],
      ["mention", "@Ann"],
      ["text", " again"],
    ],
  );
  assert.equal(joined(text, ["Ann"]), text);
});

test("a mention inside an address stays part of the link", () => {
  const segments = splitMessage("https://example.com/@Ann", ["Ann"]);
  assert.deepEqual(segments.map((s) => s.kind), ["link"]);
});

test("the longer of two names wins, and names are not patterns", () => {
  assert.deepEqual(splitMessage("@Alice @a.b @axb", ["Al", "Alice", "a.b"]), [
    { kind: "mention", text: "@Alice" },
    { kind: "text", text: " " },
    { kind: "mention", text: "@a.b" },
    { kind: "text", text: " @axb" },
  ]);
});

test("an @ nobody was named by is left alone", () => {
  assert.deepEqual(splitMessage("@Bob", ["Ann"]), [{ kind: "text", text: "@Bob" }]);
});
