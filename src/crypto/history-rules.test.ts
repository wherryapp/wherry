import assert from "node:assert/strict";
import { test } from "node:test";
import { planIngest, sameKey } from "./history-rules";

const e = (conversationId: string, generation: number) => ({ conversationId, generation });

test("a key not held is always unwrapped, checked or not", () => {
  assert.deepEqual(planIngest([e("a", 1), e("a", 2)], new Set(["a:1"]), new Set(["a:1", "a:2"])), [e("a", 2)]);
});

test("a held key is compared once", () => {
  assert.deepEqual(planIngest([e("a", 1)], new Set(["a:1"]), new Set()), [e("a", 1)]);
  assert.deepEqual(planIngest([e("a", 1)], new Set(["a:1"]), new Set(["a:1"])), []);
});

test("missing keys come first and are not limited; comparisons are, newest first", () => {
  const held = new Set(["a:1", "b:7", "c:3"]);
  const entries = [e("a", 1), e("b", 7), e("c", 3), e("d", 1), e("e", 1)];
  assert.deepEqual(planIngest(entries, held, new Set(), 2), [e("d", 1), e("e", 1), e("b", 7), e("c", 3)]);
});

test("keys are the same only byte for byte", () => {
  assert.equal(sameKey(new Uint8Array([1, 2]), new Uint8Array([1, 2])), true);
  assert.equal(sameKey(new Uint8Array([1, 2]), new Uint8Array([1, 3])), false);
  assert.equal(sameKey(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3])), false);
});
