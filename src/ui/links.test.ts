import assert from "node:assert/strict";
import { test } from "node:test";
import { findLinks, linkHost, safeHref } from "./links";

const shown = (text: string): string[] =>
  findLinks(text).map((link) => text.slice(link.start, link.end));

test("finds addresses in a sentence without its punctuation", () => {
  assert.deepEqual(shown("see https://example.com/a?b=1#c, then www.example.org."), [
    "https://example.com/a?b=1#c",
    "www.example.org",
  ]);
  assert.deepEqual(shown("(https://example.com/x)"), ["https://example.com/x"]);
  assert.deepEqual(shown("https://en.wikipedia.org/wiki/Wherry_(boat)"), [
    "https://en.wikipedia.org/wiki/Wherry_(boat)",
  ]);
  assert.equal(findLinks("www.example.org")[0]?.href, "https://www.example.org/");
});

test("never links another scheme, a mid-word match or a bare word", () => {
  for (const text of [
    "javascript:alert(1)",
    "data:text/html,x",
    "file:///etc/passwd",
    "xhttps://example.com",
    "awww.nice",
    "notes.txt",
    "https://",
    "http://)",
  ]) {
    assert.deepEqual(shown(text), [], text);
  }
});

test("an address carrying a user name stays text", () => {
  assert.equal(safeHref("https://bank.example@evil.example/"), null);
  assert.deepEqual(shown("https://bank.example:x@evil.example/"), []);
});

test("a direction change ends the address", () => {
  assert.deepEqual(shown("https://example.com/\u202Egnp.exe"), ["https://example.com/"]);
});

test("the host is the real one, in punycode", () => {
  assert.equal(linkHost("https://www.example.com/a"), "example.com");
  assert.match(linkHost(safeHref("https://ex\u0430mple.com") ?? ""), /^xn--/u);
});

test("a very long message is bounded", () => {
  assert.equal(findLinks("https://a.example/ ".repeat(500)).length, 50);
  assert.equal(safeHref(`https://a.example/${"x".repeat(3000)}`), null);
  const start = performance.now();
  findLinks(`https://a.example/${")".repeat(40_000)}`);
  assert.ok(performance.now() - start < 2_000);
});
