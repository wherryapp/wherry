import assert from "node:assert/strict";
import { test } from "node:test";
import { writeClipboard } from "./clipboard";

test("the write starts before anything is awaited", async () => {
  const written: string[] = [];
  const done = writeClipboard("hi", {
    clipboard: {
      writeText: (text) => {
        written.push(text);
        return Promise.resolve();
      },
    },
    fallback: () => false,
  });
  assert.deepEqual(written, ["hi"]);
  assert.equal(await done, true);
});

test("a missing, rejecting or throwing clipboard falls back", async () => {
  const fallback = () => true;
  assert.equal(await writeClipboard("a", { clipboard: undefined, fallback }), true);
  const rejects = { writeText: () => Promise.reject(new Error("no")) };
  assert.equal(await writeClipboard("a", { clipboard: rejects, fallback }), true);
  const throws = {
    writeText: (): Promise<void> => {
      throw new Error("no");
    },
  };
  assert.equal(await writeClipboard("a", { clipboard: throws, fallback }), true);
});

test("both failing is false, never a rejection", async () => {
  const fallback = (): boolean => {
    throw new Error("no");
  };
  assert.equal(await writeClipboard("a", { clipboard: undefined, fallback }), false);
});
