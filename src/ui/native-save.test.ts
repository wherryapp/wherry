import assert from "node:assert/strict";
import { test } from "node:test";

import { decodeBase64 } from "../api/base64.js";
import { PIECE_BYTES, saveInPieces, type Invoke } from "./native-save.js";
import { saveTarget } from "./save-file.js";

/** The plugin's contract, in memory: `offset` must be where the last ended. */
function fakePlugin(failAt?: string) {
  const commands: string[] = [];
  const written: number[] = [];
  const invoke: Invoke = async (command, args) => {
    commands.push(command);
    if (command === failAt) throw { code: "no_space", message: "full" };
    if (command === "begin") return { id: 7 };
    assert.equal(args["id"], 7);
    if (command === "append") {
      assert.equal(args["offset"], written.length);
      for (const byte of decodeBase64(args["data"] as string)) written.push(byte);
    }
    if (command === "finish") assert.equal(args["size"], written.length);
    return null;
  };
  return { invoke, commands, written };
}

const target = saveTarget("a.bin", "application/octet-stream");

test("the pieces arrive in order and add up to the file", async () => {
  const bytes = new Uint8Array(PIECE_BYTES * 2 + 5).map((_, i) => (i * 31) % 251);
  const plugin = fakePlugin();
  await saveInPieces(plugin.invoke, bytes, target);
  assert.deepEqual(plugin.commands, ["begin", "append", "append", "append", "finish"]);
  assert.ok(Buffer.from(plugin.written).equals(Buffer.from(bytes)));
});

test("an empty file is still a file", async () => {
  const plugin = fakePlugin();
  await saveInPieces(plugin.invoke, new Uint8Array(0), target);
  assert.deepEqual(plugin.commands, ["begin", "finish"]);
});

test("a failure abandons the save and is still reported", async () => {
  for (const command of ["append", "finish"]) {
    const plugin = fakePlugin(command);
    await assert.rejects(
      saveInPieces(plugin.invoke, new Uint8Array(3), target),
      { code: "no_space" },
    );
    assert.equal(plugin.commands.at(-1), "abandon");
  }
});

test("a save that never began has nothing to abandon", async () => {
  const plugin = fakePlugin("begin");
  await assert.rejects(saveInPieces(plugin.invoke, new Uint8Array(0), target));
  assert.deepEqual(plugin.commands, ["begin"]);
});
