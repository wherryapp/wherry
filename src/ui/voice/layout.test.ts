import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_CALL_LAYOUT,
  STRIP_SIZE_DEFAULT,
  STRIP_SIZE_MAX,
  STRIP_SIZE_MIN,
  arrange,
  bestGrid,
  clampStripSize,
  collapsedLabel,
  orderTiles,
  readCallLayout,
  resolveStripSide,
  stageOf,
  type LayoutTile,
} from "./layout";

const tile = (key: string, source: "camera" | "screen", self = false): LayoutTile => ({
  key,
  source,
  self,
});
const ownScreen = tile("self/screen", "screen", true);
const ownCamera = tile("self/camera", "camera", true);
const theirScreen = tile("b/screen", "screen");
const theirCamera = tile("b/camera", "camera");
const thirdCamera = tile("c/camera", "camera");

test("stage: both sharing and nothing staged puts *their* screen on the stage, not yours", () => {
  // The defect behind "their stream is hard to see": the old featureOf took
  // the first screen, and your own was listed first.
  assert.equal(stageOf([ownScreen, theirScreen, theirCamera], null), theirScreen);
});

test("stage: only you sharing stages somebody else's camera, yours only when alone", () => {
  assert.equal(stageOf([ownScreen, theirCamera], null), theirCamera);
  assert.equal(stageOf([ownScreen, ownCamera], null), ownScreen);
  assert.equal(stageOf([ownScreen], null), ownScreen);
});

test("stage: a staged tile wins while it exists, and is forgotten when it goes", () => {
  assert.equal(stageOf([ownScreen, theirScreen], "self/screen"), ownScreen);
  assert.equal(stageOf([theirScreen, theirCamera], "b/camera"), theirCamera);
  assert.equal(stageOf([theirScreen, theirCamera], "gone/screen"), theirScreen);
});

test("stage: cameras alone are a grid of equals, one tile alone is the stage", () => {
  assert.equal(stageOf([theirCamera, thirdCamera, ownCamera], null), null);
  assert.equal(stageOf([theirCamera], null), theirCamera);
  assert.equal(stageOf([], null), null);
});

test("order: arranged keys first, then new arrivals, your own last", () => {
  const tiles = [ownCamera, theirCamera, thirdCamera, theirScreen];
  assert.deepEqual(
    orderTiles(tiles, []).map((t) => t.key),
    ["b/camera", "c/camera", "b/screen", "self/camera"],
  );
  assert.deepEqual(
    orderTiles(tiles, ["c/camera", "self/camera", "gone/camera"]).map((t) => t.key),
    ["c/camera", "self/camera", "b/camera", "b/screen"],
  );
});

test("strip side: auto is right on a wide box and below on a tall one", () => {
  assert.equal(resolveStripSide("auto", { width: 1400, height: 700 }), "right");
  assert.equal(resolveStripSide("auto", { width: 390, height: 700 }), "bottom");
  assert.equal(resolveStripSide("auto", { width: 900, height: 800 }), "bottom");
  assert.equal(resolveStripSide("auto", { width: 0, height: 0 }), "bottom");
  assert.equal(resolveStripSide("bottom", { width: 1400, height: 700 }), "bottom");
  assert.equal(resolveStripSide("right", { width: 390, height: 700 }), "right");
});

test("grid: the column count that makes the biggest 16:9 tile", () => {
  // Two tiles in a wide box sit side by side; in a tall one, stacked.
  assert.equal(bestGrid(2, { width: 1600, height: 600 }, 0).columns, 2);
  assert.equal(bestGrid(2, { width: 600, height: 1000 }, 0).columns, 1);
  // Four in a 16:9 box: two by two, each half the width.
  assert.deepEqual(bestGrid(4, { width: 1600, height: 900 }, 0), { columns: 2, tileWidth: 800 });
  assert.deepEqual(bestGrid(0, { width: 1600, height: 900 }), { columns: 1, tileWidth: 0 });
  assert.deepEqual(bestGrid(3, { width: 0, height: 900 }), { columns: 1, tileWidth: 0 });
});

test("prefs: anything stored that is not a known value reads as the default", () => {
  assert.deepEqual(readCallLayout(undefined), DEFAULT_CALL_LAYOUT);
  assert.deepEqual(readCallLayout("grid"), DEFAULT_CALL_LAYOUT);
  assert.deepEqual(
    readCallLayout({ mode: "grid", stripSide: "right", stripSize: 0.4, selfView: "chip" }),
    { mode: "grid", stripSide: "right", stripSize: 0.4, selfView: "chip" },
  );
  assert.deepEqual(
    readCallLayout({ mode: "tiles", stripSide: "left", stripSize: "big", selfView: "hidden" }),
    DEFAULT_CALL_LAYOUT,
  );
  assert.equal(readCallLayout({ stripSize: 2 }).stripSize, STRIP_SIZE_MAX);
  assert.equal(clampStripSize(0), STRIP_SIZE_MIN);
  assert.equal(clampStripSize(Number.NaN), STRIP_SIZE_DEFAULT);
});

test("arrange: focus stages their screen and strips the rest, yours last", () => {
  const result = arrange({
    tiles: [ownScreen, ownCamera, theirScreen, theirCamera],
    prefs: DEFAULT_CALL_LAYOUT,
    staged: null,
    order: [],
    box: { width: 1400, height: 700 },
  });
  assert.equal(result.stage, theirScreen);
  assert.deepEqual(
    result.rest.map((t) => t.key),
    ["b/camera", "self/screen", "self/camera"],
  );
  assert.deepEqual(result.collapsed, []);
  assert.equal(result.side, "right");
});

test("arrange: grid has no stage, even with a screen or a staged tile", () => {
  const result = arrange({
    tiles: [ownScreen, theirScreen],
    prefs: { ...DEFAULT_CALL_LAYOUT, mode: "grid" },
    staged: "b/screen",
    order: [],
    box: { width: 1400, height: 700 },
  });
  assert.equal(result.stage, null);
  assert.deepEqual(result.rest.map((t) => t.key), ["b/screen", "self/screen"]);
});

test("arrange: the chip takes your own tiles out of the layout and never anybody else's", () => {
  const result = arrange({
    tiles: [ownScreen, ownCamera, theirCamera],
    prefs: { ...DEFAULT_CALL_LAYOUT, selfView: "chip" },
    staged: "self/screen",
    order: [],
    box: { width: 1400, height: 700 },
  });
  assert.deepEqual(result.collapsed, [ownScreen, ownCamera]);
  // Your staged screen is collapsed, so the stage falls to what is left.
  assert.equal(result.stage, theirCamera);
  assert.deepEqual(result.rest, []);
  assert.equal(collapsedLabel(result.collapsed), "You're sharing your screen and camera");
  assert.equal(collapsedLabel([ownScreen]), "You're sharing your screen");
  assert.equal(collapsedLabel([ownCamera]), "Your camera is on");
});
