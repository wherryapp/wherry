import assert from "node:assert/strict";
import { test } from "node:test";

import { isExecutable } from "./file-policy.js";
import {
  safeFileName,
  saveFailure,
  saveLine,
  savePath,
  saveTarget,
} from "./save-file.js";

test("only the plugin's own answer moves a save off the link", () => {
  assert.equal(savePath({ saves: true }), "native");
  assert.equal(savePath({ saves: false }), "too-old");
  // No plugin, or one that answered something else: behave as before.
  for (const answer of [undefined, null, true, "yes", {}, { saves: "true" }, []]) {
    assert.equal(savePath(answer), "link");
  }
});

test("an ordinary name is left alone", () => {
  for (const name of ["report.pdf", "Holiday plan (final) v2.docx", "日本語.txt", "👩‍👧 list.csv"]) {
    assert.equal(safeFileName(name), name);
  }
});

test("a name is never a path, hidden, or empty", () => {
  assert.equal(safeFileName("../../data/app.wherry/x.db"), "_.._data_app.wherry_x.db");
  assert.equal(safeFileName("..\\..\\Windows\\a.dll"), "_.._Windows_a.dll");
  assert.equal(safeFileName("/etc/passwd"), "_etc_passwd");
  assert.equal(safeFileName(".nomedia"), "nomedia");
  for (const name of ["", " ", ".", "..", "...", "\u0000\n", "\u202E", "\uD800"]) {
    assert.equal(safeFileName(name), "attachment", JSON.stringify(name));
  }
});

test("control, direction and unpaired characters are dropped", () => {
  assert.equal(safeFileName("a\u0000b\nc\u2028d\uDC00.pdf"), "abcd.pdf");
  assert.equal(safeFileName("invoice\u202Efdp.exe"), "invoicefdp.exe");
});

test("what Windows and FAT refuse is replaced", () => {
  assert.equal(safeFileName('a:b*c?d"e<f>g|h.txt'), "a_b_c_d_e_f_g_h.txt");
  assert.equal(safeFileName("NUL"), "_NUL");
  assert.equal(safeFileName("com1.txt"), "_com1.txt");
  assert.equal(safeFileName("console.txt"), "console.txt");
});

test("cleaning a name never hides that the file can run", () => {
  for (const name of ["x.apk", "x.exe. ", "a/b.exe", "x.pdf.exe", "..exe.exe", "x\u202Efdp.apk"]) {
    assert.equal(isExecutable(name), true, name);
    assert.equal(isExecutable(safeFileName(name)), true, name);
  }
});

test("a long name is cut by bytes and keeps its extension", () => {
  const bytes = (text: string): number => new TextEncoder().encode(text).length;
  const latin = safeFileName(`${"a".repeat(400)}.pdf`);
  assert.equal(bytes(latin), 180);
  assert.ok(latin.endsWith(".pdf"));

  const emoji = safeFileName(`${"😀".repeat(100)}.pdf`);
  assert.ok(bytes(emoji) <= 180);
  assert.match(emoji, /^(?:😀)+\.pdf$/u);

  // Not an extension: the whole name is cut.
  assert.equal(bytes(safeFileName(`a.${"b".repeat(400)}`)), 180);
});

test("a photo goes to Pictures under a name that says it is one", () => {
  assert.deepEqual(saveTarget("IMG_1.JPEG", "image/jpeg"), {
    name: "IMG_1.JPEG",
    collection: "pictures",
    mimeType: "image/jpeg",
  });
  assert.equal(saveTarget("photo.apk", "image/png").name, "photo.apk.png");
  assert.equal(saveTarget("png", "image/png").name, "png.png");
});

test("everything else goes to Downloads, and its claimed type goes nowhere", () => {
  const download = (name: string) => ({ name, collection: "downloads", mimeType: null });
  assert.deepEqual(saveTarget("report.pdf", "application/pdf"), download("report.pdf"));
  assert.deepEqual(
    saveTarget("report.pdf", "application/vnd.android.package-archive"),
    download("report.pdf"),
  );
  assert.deepEqual(saveTarget("drawing.svg", "image/svg+xml"), download("drawing.svg"));
  // A type that is a property of every object is still not a photo.
  assert.deepEqual(saveTarget("a.txt", "constructor"), download("a.txt"));
});

test("a full device is told apart from any other failure", () => {
  assert.equal(saveFailure({ code: "no_space", message: "…" }), "no-space");
  for (const error of [{ code: "failed" }, new Error("no_space"), "no_space", null]) {
    assert.equal(saveFailure(error), "failed");
  }
});

test("each outcome has one line", () => {
  assert.equal(saveLine({ state: "idle" }), null);
  assert.equal(saveLine({ state: "saved", collection: "pictures" }), "Saved to Pictures");
  assert.equal(saveLine({ state: "saved", collection: "downloads" }), "Saved to Downloads");
  assert.match(saveLine({ state: "failed", reason: "too-old" }) ?? "", /Android 10/);
});
