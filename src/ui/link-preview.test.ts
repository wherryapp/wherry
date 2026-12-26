import assert from "node:assert/strict";
import { test } from "node:test";
import { previewTarget, shownPreview } from "./link-preview.ts";

const preview = { url: "https://example.com/a", title: "A" };

test("the first link is the one previewed", () => {
  assert.equal(previewTarget("see https://a.example/x and https://b.example"), "https://a.example/x");
  assert.equal(previewTarget("www.example.com"), "https://www.example.com/");
  assert.equal(previewTarget("no link"), null);
});

test("a preview is drawn only beside its own link", () => {
  const found = shownPreview(preview, "look: https://example.com/a.");
  assert.equal(found?.href, "https://example.com/a");
  assert.equal(found?.host, "example.com");
  assert.equal(shownPreview(preview, "https://evil.example/a"), null);
  assert.equal(shownPreview(preview, "https://example.com/a/b"), null);
  // An edit that took the link out.
  assert.equal(shownPreview(preview, "never mind"), null);
  assert.equal(shownPreview(undefined, preview.url), null);
});

test("an address that may not be a link is never drawn", () => {
  for (const url of ["javascript:alert(1)", "https://a@example.com/", "data:text/html,x"]) {
    assert.equal(shownPreview({ url, title: "A" }, url), null);
  }
});

test("the host is punycode, so a lookalike letter shows", () => {
  const url = "https://ex\u0430mple.com/";
  const found = shownPreview({ url, title: "A" }, url);
  assert.match(found?.host ?? "", /^xn--/u);
});
