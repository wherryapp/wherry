// How big a video tile is drawn, for the layer it asks for
// (docs/prompts/call-layout-plan.md, stage 4).
//
// `rules.ts`'s `subscriptionFor` decides the layer from a size class rather
// than from whether a tile is on the stage: a camera dragged large in the
// strip deserves its top layer, and a screen shrunk to a strip thumbnail
// should not pull ~8 Mbps of 1440p to draw it at 200 px. This file turns a
// measured height into that class and keeps it steady:
//
// - **Device pixels**, not CSS pixels: a 300 px-tall tile on a 2x display
//   is 600 pixels of picture, and the layer is about pixels.
// - **Hysteresis** between classes, so a tile sitting on a threshold does
//   not alternate.
// - **A settle**: a new class is reported only once it has held for
//   `TILE_SIZE_SETTLE_MS`, so dragging a divider does not flip layers on
//   every frame. The first measurement is reported at once -- a tile that
//   just appeared has nothing to flip from.
//
// The decisions are pure and tested (`tile-size.test.ts`); the reporter is
// the timer around them. A tile's hook is `use-tile-size.ts` (kept apart so
// this file imports nothing that needs a browser); the PiP window uses the
// reporter directly (`pip.ts`), measuring the window rather than an element.

import type { TileSize } from "../../voice/rules";

export type { TileSize };

/** At or above this many device pixels tall a tile is `large`. */
export const LARGE_AT_PX = 360;
/** A `large` tile stays large down to this height (exclusive). */
export const LARGE_UNTIL_PX = 300;
/** Below this a tile is a `thumb`. */
export const THUMB_BELOW_PX = 240;
/** A `thumb` stays a thumb until it is at least this tall. */
export const THUMB_UNTIL_PX = 270;
/** How long a new class must hold before it is reported. */
export const TILE_SIZE_SETTLE_MS = 500;

/**
 * The class a tile `height` device pixels tall belongs to, given the class
 * it is in now (null for none yet). Each boundary has a band in which the
 * current class holds: large is entered at 360 and left below 300; thumb is
 * entered below 240 and left at 270.
 */
export function classifyTileSize(height: number, current: TileSize | null): TileSize {
  if (current === "large" && height >= LARGE_UNTIL_PX) return "large";
  if (height >= LARGE_AT_PX) return "large";
  if (current === "thumb" && height < THUMB_UNTIL_PX) return "thumb";
  if (height < THUMB_BELOW_PX) return "thumb";
  return "small";
}

export type TileSizeSettle = {
  /** What was last reported, or null for nothing yet. */
  reported: TileSize | null;
  /** A different class seen since, waiting out the settle. */
  pending: TileSize | null;
  /** When `pending` was first seen. */
  since: number | null;
};

export const UNSETTLED: TileSizeSettle = { reported: null, pending: null, since: null };

/**
 * One measurement through the hysteresis and the settle. Returns the next
 * state, the class to report now (or null), and how long to wait before
 * calling again with the same height when a class is pending (ResizeObserver
 * fires on change only, so the caller has to come back by itself).
 */
export function settleTileSize(
  state: TileSizeSettle,
  height: number,
  now: number,
): { state: TileSizeSettle; report: TileSize | null; waitMs: number | null } {
  const wanted = classifyTileSize(height, state.reported);
  if (state.reported === null) {
    return { state: { reported: wanted, pending: null, since: null }, report: wanted, waitMs: null };
  }
  if (wanted === state.reported) {
    // Back where it was before the settle ran out: nothing changed.
    return { state: { ...state, pending: null, since: null }, report: null, waitMs: null };
  }
  if (state.pending !== wanted || state.since === null) {
    return {
      state: { ...state, pending: wanted, since: now },
      report: null,
      waitMs: TILE_SIZE_SETTLE_MS,
    };
  }
  const left = TILE_SIZE_SETTLE_MS - (now - state.since);
  if (left > 0) return { state, report: null, waitMs: left };
  return { state: { reported: wanted, pending: null, since: null }, report: wanted, waitMs: null };
}

/**
 * The settle with its timer: hand it heights (device pixels) as they are
 * measured, and it calls `report` with each settled class. A height of 0
 * is ignored -- an element not laid out yet, or `display: none`, which
 * would otherwise report a thumbnail for a frame and then settle up.
 */
export function createTileSizeReporter(report: (size: TileSize) => void): {
  measure: (height: number) => void;
  dispose: () => void;
} {
  let state = UNSETTLED;
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const run = (): void => {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    timer = null;
    const step = settleTileSize(state, last, Date.now());
    state = step.state;
    if (step.report) report(step.report);
    if (step.waitMs !== null) timer = setTimeout(run, step.waitMs);
  };
  return {
    measure(height: number): void {
      if (!(height > 0)) return;
      last = height;
      run();
    },
    dispose(): void {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

/**
 * How tall the picture is actually drawn inside a box of `boxWidth` x
 * `boxHeight` with `object-contain`: a 16:9 screen in a tall stage is
 * letterboxed and draws shorter than its element. Without the picture's own
 * size (none yet, or a transport whose `<video>` only marks where the shell
 * draws) the box's height is the answer.
 */
export function drawnHeight(
  boxWidth: number,
  boxHeight: number,
  videoWidth: number,
  videoHeight: number,
): number {
  if (!(videoWidth > 0 && videoHeight > 0 && boxWidth > 0)) return boxHeight;
  return Math.min(boxHeight, (boxWidth * videoHeight) / videoWidth);
}

/** Device pixels per CSS pixel, 1 where there is no window. */
export function devicePixelRatioNow(): number {
  return typeof window !== "undefined" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
}
