import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHECK_INTERVAL_MS,
  NUDGE_MIN_GAP_MS,
  RETRY_AFTER_FAILURE_MS,
  mayRestartNow,
  nextCheckDelay,
  nudgeAllowed,
  updaterBanner,
} from "./rules";

test("checks again on the interval, sooner after a failure, never once found", () => {
  assert.equal(nextCheckDelay("none"), CHECK_INTERVAL_MS);
  assert.equal(nextCheckDelay("failed"), RETRY_AFTER_FAILURE_MS);
  assert.equal(nextCheckDelay("found"), null);
  assert.ok(RETRY_AFTER_FAILURE_MS < CHECK_INTERVAL_MS);
});

test("a nudge checks only when idle, not already checking, and not too soon", () => {
  const now = 1_000_000_000;
  assert.equal(nudgeAllowed({ kind: "idle" }, null, false, now), true);
  assert.equal(nudgeAllowed({ kind: "idle" }, now - NUDGE_MIN_GAP_MS, false, now), true);
  assert.equal(nudgeAllowed({ kind: "idle" }, now - NUDGE_MIN_GAP_MS + 1, false, now), false);
  assert.equal(nudgeAllowed({ kind: "idle" }, null, true, now), false);
  assert.equal(nudgeAllowed({ kind: "off" }, null, false, now), false);
  assert.equal(nudgeAllowed({ kind: "ready", version: "0.5.0" }, null, false, now), false);
  assert.equal(nudgeAllowed({ kind: "downloading", version: "0.5.0" }, null, false, now), false);
});

test("a restart is offered only outside a call", () => {
  assert.equal(mayRestartNow("idle"), true);
  for (const phase of ["connecting", "connected", "reconnecting", "elsewhere"]) {
    assert.equal(mayRestartNow(phase), false, phase);
  }
});

test("the banner shows a ready update, holding the restart during a call", () => {
  assert.deepEqual(updaterBanner({ kind: "ready", version: "0.5.0" }, "idle"), {
    kind: "ready",
    version: "0.5.0",
    canRestart: true,
  });
  assert.deepEqual(updaterBanner({ kind: "ready", version: "0.5.0" }, "connected"), {
    kind: "ready",
    version: "0.5.0",
    canRestart: false,
  });
});

test("nothing shows while idle or downloading; installing and failures show", () => {
  assert.deepEqual(updaterBanner({ kind: "off" }, "idle"), { kind: "none" });
  assert.deepEqual(updaterBanner({ kind: "idle" }, "idle"), { kind: "none" });
  assert.deepEqual(updaterBanner({ kind: "downloading", version: "0.5.0" }, "idle"), { kind: "none" });
  assert.deepEqual(updaterBanner({ kind: "installing", version: "0.5.0" }, "idle"), {
    kind: "installing",
    version: "0.5.0",
  });
  assert.deepEqual(updaterBanner({ kind: "install-failed", version: "0.5.0" }, "idle"), {
    kind: "install-failed",
    version: "0.5.0",
  });
});
