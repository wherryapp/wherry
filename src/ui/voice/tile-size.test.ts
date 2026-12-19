import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyTileSize,
  createTileSizeReporter,
  drawnHeight,
  settleTileSize,
  TILE_SIZE_SETTLE_MS,
  UNSETTLED,
  type TileSize,
} from "./tile-size";

test("classify: the thresholds from nothing", () => {
  assert.equal(classifyTileSize(1080, null), "large");
  assert.equal(classifyTileSize(360, null), "large");
  assert.equal(classifyTileSize(359, null), "small");
  assert.equal(classifyTileSize(240, null), "small");
  assert.equal(classifyTileSize(239, null), "thumb");
  assert.equal(classifyTileSize(1, null), "thumb");
});

test("classify: large holds down to 300 and leaves below it", () => {
  assert.equal(classifyTileSize(330, "large"), "large");
  assert.equal(classifyTileSize(300, "large"), "large");
  assert.equal(classifyTileSize(299, "large"), "small");
  // Straight through small to a thumbnail.
  assert.equal(classifyTileSize(200, "large"), "thumb");
  // And small does not become large inside the band.
  assert.equal(classifyTileSize(330, "small"), "small");
  assert.equal(classifyTileSize(360, "small"), "large");
});

test("classify: thumb is entered below 240 and left at 270", () => {
  assert.equal(classifyTileSize(239, "small"), "thumb");
  assert.equal(classifyTileSize(250, "thumb"), "thumb");
  assert.equal(classifyTileSize(269, "thumb"), "thumb");
  assert.equal(classifyTileSize(270, "thumb"), "small");
  assert.equal(classifyTileSize(400, "thumb"), "large");
  assert.equal(classifyTileSize(250, "small"), "small");
});

test("settle: the first measurement is reported at once", () => {
  const step = settleTileSize(UNSETTLED, 500, 0);
  assert.equal(step.report, "large");
  assert.equal(step.waitMs, null);
  assert.equal(step.state.reported, "large");
});

test("settle: a new class is reported only after it holds for the settle", () => {
  let state = settleTileSize(UNSETTLED, 500, 0).state;
  let step = settleTileSize(state, 200, 1000);
  assert.equal(step.report, null);
  assert.equal(step.waitMs, TILE_SIZE_SETTLE_MS);
  state = step.state;
  // Still small part way: nothing yet, and the rest of the wait.
  step = settleTileSize(state, 210, 1200);
  assert.equal(step.report, null);
  assert.equal(step.waitMs, TILE_SIZE_SETTLE_MS - 200);
  state = step.state;
  step = settleTileSize(state, 210, 1000 + TILE_SIZE_SETTLE_MS);
  assert.equal(step.report, "thumb");
  assert.equal(step.waitMs, null);
  assert.equal(step.state.reported, "thumb");
});

test("settle: a divider dragged through and back reports nothing", () => {
  let state = settleTileSize(UNSETTLED, 500, 0).state;
  // Down through small and thumb, every frame, then back up -- inside the settle.
  const heights = [450, 380, 320, 290, 250, 220, 200, 230, 280, 340, 420];
  let t = 1000;
  const reports: TileSize[] = [];
  for (const h of heights) {
    const step = settleTileSize(state, h, t);
    state = step.state;
    if (step.report) reports.push(step.report);
    t += 16;
  }
  assert.deepEqual(reports, []);
  assert.equal(state.reported, "large");
  assert.equal(state.pending, null);
});

test("settle: changing pending class restarts the wait", () => {
  let state = settleTileSize(UNSETTLED, 500, 0).state;
  state = settleTileSize(state, 280, 0).state; // pending small
  const step = settleTileSize(state, 100, 400); // now thumb: a fresh wait
  assert.equal(step.report, null);
  assert.equal(step.waitMs, TILE_SIZE_SETTLE_MS);
  assert.equal(step.state.pending, "thumb");
  assert.equal(settleTileSize(step.state, 100, 400 + TILE_SIZE_SETTLE_MS).report, "thumb");
});

test("drawnHeight: object-contain letterboxing", () => {
  // No picture size yet, or the native transport's marker element.
  assert.equal(drawnHeight(800, 600, 0, 0), 600);
  // A 16:9 picture in a taller box is drawn by its width.
  assert.equal(drawnHeight(800, 600, 1920, 1080), 450);
  // A 4:3 picture in a 16:9 box fills the height.
  assert.equal(drawnHeight(320, 180, 640, 480), 180);
});

test("reporter: ignores zero, reports the first class, then settles on a timer", async () => {
  const reports: TileSize[] = [];
  const reporter = createTileSizeReporter((size) => reports.push(size));
  reporter.measure(0);
  assert.deepEqual(reports, []);
  reporter.measure(150);
  assert.deepEqual(reports, ["thumb"]);
  // One measurement, then nothing: ResizeObserver fires on change only, so
  // the reporter has to come back by itself.
  reporter.measure(800);
  assert.deepEqual(reports, ["thumb"]);
  await new Promise((resolve) => setTimeout(resolve, TILE_SIZE_SETTLE_MS + 50));
  assert.deepEqual(reports, ["thumb", "large"]);
  reporter.dispose();
});

test("reporter: disposed, a pending class is never reported", async () => {
  const reports: TileSize[] = [];
  const reporter = createTileSizeReporter((size) => reports.push(size));
  reporter.measure(800);
  reporter.measure(100);
  reporter.dispose();
  await new Promise((resolve) => setTimeout(resolve, TILE_SIZE_SETTLE_MS + 50));
  assert.deepEqual(reports, ["large"]);
});
