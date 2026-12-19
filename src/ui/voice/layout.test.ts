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
  dragStartsBy,
  dropTargetAt,
  moveInOrder,
  orderTiles,
  planDrop,
  stripPixels,
  stripSizeAfterDrag,
  stripSizeForKey,
  swapInOrder,
  swapWithStage,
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

// -- stage 3 --------------------------------------------------------------

test("divider: at the maximum the strip and the stage are equal, the gap taken off first", () => {
  // Row W-166: two screens, divider at 0.5, equal widths.
  const width = 1208;
  const strip = stripPixels(STRIP_SIZE_MAX, width, 8, 96);
  assert.equal(strip, 600);
  assert.equal(width - 8 - strip, strip);
  // The pixel floor holds whatever the fraction says.
  assert.equal(stripPixels(STRIP_SIZE_MIN, 400, 8, 96), 96);
  // A stored value out of range is clamped, never drawn as given.
  assert.equal(stripPixels(0.9, width, 8, 96), 600);
});

test("divider: dragging toward the strip shrinks it, away grows it, clamped both ways", () => {
  assert.equal(stripSizeAfterDrag(0.22, -100, 1008, 8), 0.32);
  assert.equal(stripSizeAfterDrag(0.22, 50, 1008, 8), 0.17);
  assert.equal(stripSizeAfterDrag(0.22, -5000, 1008, 8), STRIP_SIZE_MAX);
  assert.equal(stripSizeAfterDrag(0.22, 5000, 1008, 8), STRIP_SIZE_MIN);
  // A box with no room yet answers the start, clamped.
  assert.equal(stripSizeAfterDrag(0.22, 40, 0, 8), 0.22);
});

test("divider: arrows by the strip's side, page steps, Home and End, others ignored", () => {
  assert.equal(stripSizeForKey(0.22, "ArrowLeft", "right"), 0.24);
  assert.equal(stripSizeForKey(0.22, "ArrowRight", "right"), 0.2);
  assert.equal(stripSizeForKey(0.22, "ArrowUp", "bottom"), 0.24);
  assert.equal(stripSizeForKey(0.22, "ArrowDown", "bottom"), 0.2);
  assert.equal(stripSizeForKey(0.22, "ArrowUp", "right"), null);
  assert.equal(stripSizeForKey(0.22, "ArrowLeft", "bottom"), null);
  assert.equal(stripSizeForKey(0.22, "PageUp", "right"), 0.32);
  assert.equal(stripSizeForKey(0.22, "PageDown", "bottom"), 0.12);
  assert.equal(stripSizeForKey(0.49, "ArrowLeft", "right"), STRIP_SIZE_MAX);
  assert.equal(stripSizeForKey(0.3, "Home", "right"), STRIP_SIZE_MIN);
  assert.equal(stripSizeForKey(0.3, "End", "right"), STRIP_SIZE_MAX);
  assert.equal(stripSizeForKey(0.3, "Escape", "right"), null);
  // Repeated presses do not drift off two decimals.
  let size = STRIP_SIZE_DEFAULT;
  for (let i = 0; i < 14; i++) size = stripSizeForKey(size, "ArrowLeft", "right") ?? size;
  assert.equal(size, STRIP_SIZE_MAX);
});

test("drag start: a finger holds, a mouse or a pen moves", () => {
  assert.equal(dragStartsBy("touch"), "hold");
  assert.equal(dragStartsBy("mouse"), "move");
  assert.equal(dragStartsBy("pen"), "move");
});

test("order: earlier and later move one place, and stop at the ends", () => {
  const keys = ["a", "b", "c"];
  assert.deepEqual(moveInOrder(keys, "b", -1), ["b", "a", "c"]);
  assert.deepEqual(moveInOrder(keys, "b", 1), ["a", "c", "b"]);
  assert.deepEqual(moveInOrder(keys, "a", -1), keys);
  assert.deepEqual(moveInOrder(keys, "c", 1), keys);
  assert.deepEqual(moveInOrder(keys, "gone", 1), keys);
});

test("order: a swap trades exactly two places", () => {
  assert.deepEqual(swapInOrder(["a", "b", "c", "d"], "a", "c"), ["c", "b", "a", "d"]);
  assert.deepEqual(swapInOrder(["a", "b"], "a", "gone"), ["a", "b"]);
});

test("order: a swap with the stage puts the old stage tile where the new one was", () => {
  assert.deepEqual(swapWithStage(["a", "b", "c"], "b", "s"), ["a", "s", "c"]);
  // The stage tile was in the order from earlier: it is not listed twice.
  assert.deepEqual(swapWithStage(["s", "a", "b"], "b", "s"), ["a", "s"]);
  // No stage (a grid of equals): the tile just leaves the order.
  assert.deepEqual(swapWithStage(["a", "b"], "a", null), ["b"]);
});

test("drop: the zone under the pointer, never the tile being dragged", () => {
  const zones = [
    { kind: "stage" as const, key: "s", left: 0, top: 0, right: 800, bottom: 600 },
    { kind: "tile" as const, key: "a", left: 808, top: 0, right: 1000, bottom: 108 },
    { kind: "tile" as const, key: "b", left: 808, top: 116, right: 1000, bottom: 224 },
  ];
  assert.deepEqual(dropTargetAt(zones, 400, 300, "a"), { kind: "stage", key: "s" });
  assert.deepEqual(dropTargetAt(zones, 900, 150, "a"), { kind: "tile", key: "b" });
  assert.equal(dropTargetAt(zones, 900, 50, "a"), null);
  // The gap between two tiles is nobody.
  assert.equal(dropTargetAt(zones, 900, 112, "a"), null);
});

test("drop: strip onto strip swaps, onto the stage stages it, the stage onto the strip trades", () => {
  const order = ["a", "b", "c"];
  assert.deepEqual(planDrop("a", { kind: "tile", key: "c" }, order, "s"), {
    order: ["c", "b", "a"],
  });
  assert.deepEqual(planDrop("b", { kind: "stage", key: "s" }, order, "s"), {
    order: ["a", "s", "c"],
    stage: "b",
  });
  assert.deepEqual(planDrop("s", { kind: "tile", key: "c" }, order, "s"), {
    order: ["a", "b", "s"],
    stage: "c",
  });
  assert.equal(planDrop("a", null, order, "s"), null);
  assert.equal(planDrop("a", { kind: "tile", key: "a" }, order, "s"), null);
});

test("drop then a join: the arranged order holds and the newcomer goes after it", () => {
  // Row W-167's second half, through the same orderTiles the page uses.
  const plan = planDrop("c/camera", { kind: "tile", key: "b/camera" }, ["b/camera", "c/camera", "self/camera"], null);
  assert.ok(plan);
  const joined = [theirCamera, thirdCamera, ownCamera, tile("d/camera", "camera")];
  assert.deepEqual(
    orderTiles(joined, plan.order).map((t) => t.key),
    ["c/camera", "b/camera", "self/camera", "d/camera"],
  );
});
