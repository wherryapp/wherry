import assert from "node:assert/strict";
import { test } from "node:test";
import { uploadName } from "./media";

test("a file sent as picked keeps its name", () => {
  assert.equal(uploadName({ name: "report.pdf", type: "application/pdf" }, "application/pdf"), "report.pdf");
  assert.equal(uploadName({ name: "cat.gif", type: "image/gif" }, "image/gif"), "cat.gif");
});

test("a file the browser has no type for keeps its name too", () => {
  assert.equal(uploadName({ name: "big.dat", type: "" }, "application/octet-stream"), "big.dat");
});

test("a re-encoded photo does not carry the original's name", () => {
  assert.equal(uploadName({ name: "IMG_0001.HEIC", type: "image/heic" }, "image/jpeg"), undefined);
});

test("no name is no name, rather than an empty one", () => {
  assert.equal(uploadName({ name: "", type: "application/pdf" }, "application/pdf"), undefined);
});
