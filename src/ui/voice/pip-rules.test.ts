import assert from "node:assert/strict";
import { test } from "node:test";
import { PIP_RECONNECT_GRACE_MS, pipVerdict } from "./pip-rules";

const base = { phase: "connected", live: true, now: 1000, reconnectedAt: null };

test("a live source keeps the window", () => {
  assert.equal(pipVerdict(base), "keep");
});

test("a stopped share closes it at once", () => {
  assert.equal(pipVerdict({ ...base, live: false }), "close");
});

test("a reconnect keeps it, and allows the list a moment afterwards", () => {
  assert.equal(pipVerdict({ ...base, phase: "reconnecting", live: false }), "keep");
  assert.deepEqual(pipVerdict({ ...base, live: false, reconnectedAt: 900 }), {
    recheckIn: PIP_RECONNECT_GRACE_MS - 100,
  });
  assert.equal(
    pipVerdict({ ...base, live: false, reconnectedAt: 1000 - PIP_RECONNECT_GRACE_MS }),
    "close",
  );
});

test("the call ending closes it", () => {
  assert.equal(pipVerdict({ ...base, phase: "idle", live: true }), "close");
});
