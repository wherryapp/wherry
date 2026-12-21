import assert from "node:assert/strict";
import { test } from "node:test";
import { popoverSide } from "./popover-place";

test("a trigger near the top opens below it", () => {
  assert.deepEqual(popoverSide({ top: 10, bottom: 46 }, 700), { side: "below", top: 52, maxHeight: 640 });
});

test("a trigger at the bottom edge opens upwards, with the room above", () => {
  // The call page's controls: 8px below them is no card at all.
  assert.deepEqual(popoverSide({ top: 640, bottom: 684 }, 697), {
    side: "above",
    bottom: 63,
    maxHeight: 626,
  });
});

test("comfortable room below wins even where above has more", () => {
  assert.equal(popoverSide({ top: 560, bottom: 600 }, 1000).side, "below");
});

test("in a short window the roomier side wins", () => {
  assert.equal(popoverSide({ top: 60, bottom: 90 }, 300).side, "below");
  assert.equal(popoverSide({ top: 200, bottom: 230 }, 300).side, "above");
});

test("no trigger sits at the top margin", () => {
  assert.deepEqual(popoverSide(null, 700), { side: "below", top: 8, maxHeight: 684 });
});
