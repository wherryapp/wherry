import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareForUpload, uploadName } from "./media";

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

test("a video is sent as picked, name and all, even where it cannot be measured", async () => {
  // Node has no <video>, which is the case of a browser that cannot read one.
  const file = new File([new Uint8Array([1, 2, 3])], "clip.mp4", { type: "video/mp4" });
  const prepared = await prepareForUpload(file, 100);
  assert.deepEqual(prepared, { bytes: new Uint8Array([1, 2, 3]), mediaType: "video/mp4" });
  assert.equal(uploadName(file, "video/mp4"), "clip.mp4");
});
