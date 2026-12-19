// The call page's layout, as pure decisions (docs/prompts/call-layout-plan.md,
// stage 1): which tile is on the stage, what order the strip is in, which
// side the strip goes, how many columns a grid has, and where your own tiles
// go. The page measures and draws; this file decides, so the test beside it
// runs under bare node:test.
//
// **Every layout here tiles the space and nothing overlaps** (decision L1).
// That is not taste: on the desktop apps a tile is a native window above the
// page (voice/rules.ts's `tilesDrawAbovePage`), and the page controls neither
// the order two such windows stack in nor anything it draws over one. A
// layout that never overlaps cannot hit either.

/** What the layout needs to know about a tile; the page's Tile has more. */
export type LayoutTile = {
  /** `identity/source`, `self/camera` and `self/screen` for our own. */
  key: string;
  source: "camera" | "screen";
  self: boolean;
};

export type CallLayoutMode = "focus" | "grid";
export type StripSide = "auto" | "right" | "bottom";
/** Your own tiles: drawn like anybody's, or collapsed to a one-line chip. */
export type SelfView = "tile" | "chip";

/** The per-device layout preferences (decision L4), stored with the voice
 *  prefs. What is on the stage and the strip's order are per call and are
 *  not in here: they name people, and the next call has different ones. */
export type CallLayoutPrefs = {
  mode: CallLayoutMode;
  stripSide: StripSide;
  /** The strip's share of the stage axis: its width when it is on the right,
   *  its height when it is below. At the maximum a two-tile Focus layout is
   *  side by side, so "both screens equal" needs no mode of its own. */
  stripSize: number;
  selfView: SelfView;
};

export const STRIP_SIZE_MIN = 0.12;
export const STRIP_SIZE_MAX = 0.5;
export const STRIP_SIZE_DEFAULT = 0.22;

export const DEFAULT_CALL_LAYOUT: CallLayoutPrefs = {
  mode: "focus",
  stripSide: "auto",
  stripSize: STRIP_SIZE_DEFAULT,
  selfView: "tile",
};

/** Past this width-to-height ratio an `auto` strip goes on the right. A
 *  16:9 window is 1.78, a laptop's call page under its header and controls
 *  is wider still; a phone in portrait is well under 1. Below the stage, a
 *  strip on a wide window takes a 16:9 row's height off every tile on the
 *  stage, which is what made somebody else's share small. */
export const STRIP_RIGHT_RATIO = 1.3;

export function clampStripSize(value: number): number {
  if (!Number.isFinite(value)) return STRIP_SIZE_DEFAULT;
  return Math.min(STRIP_SIZE_MAX, Math.max(STRIP_SIZE_MIN, value));
}

/** A stored value made safe, field by field; anything unknown is the default. */
export function readCallLayout(value: unknown): CallLayoutPrefs {
  const stored = (typeof value === "object" && value !== null ? value : {}) as Record<
    string,
    unknown
  >;
  return {
    mode: stored.mode === "grid" ? "grid" : "focus",
    stripSide:
      stored.stripSide === "right" || stored.stripSide === "bottom" ? stored.stripSide : "auto",
    stripSize: typeof stored.stripSize === "number" ? clampStripSize(stored.stripSize) : STRIP_SIZE_DEFAULT,
    selfView: stored.selfView === "chip" ? "chip" : "tile",
  };
}

/**
 * Whose tile is on the stage, when Focus has one.
 *
 * 1. The tile somebody put there (`staged`), while it exists.
 * 2. Somebody else's screen.
 * 3. When only *your* screen is shared, somebody else's camera: you know
 *    what you are sharing, and it taking the stage is what made the other
 *    person small (call-layout-plan.md, the defect). Your own screen gets
 *    the stage only when nobody else has anything on.
 * 4. A single tile, whatever it is: one tile in the grid took half the width
 *    of a page with nothing else on it, which reads as a layout fault.
 *
 * Otherwise nothing: a call of cameras alone is a grid of equals, as it was.
 * Speaking is deliberately not an input -- a stage that follows the voice
 * moves every time somebody coughs.
 */
export function stageOf<T extends LayoutTile>(
  tiles: readonly T[],
  staged: string | null,
): T | null {
  if (staged) {
    const chosen = tiles.find((tile) => tile.key === staged);
    if (chosen) return chosen;
  }
  const remoteScreen = tiles.find((tile) => !tile.self && tile.source === "screen");
  if (remoteScreen) return remoteScreen;
  const ownScreen = tiles.find((tile) => tile.self && tile.source === "screen");
  if (ownScreen) {
    return tiles.find((tile) => !tile.self) ?? ownScreen;
  }
  return tiles.length === 1 ? (tiles[0] ?? null) : null;
}

/**
 * The strip's order: the order somebody arranged (`order`, tile keys), then
 * anything new in the order it arrived, then your own tiles last unless they
 * were placed. Keys in `order` that no longer exist are ignored, so a person
 * who leaves and comes back lands where new arrivals land.
 */
export function orderTiles<T extends LayoutTile>(tiles: readonly T[], order: readonly string[]): T[] {
  const rank = new Map(order.map((key, index) => [key, index]));
  const placed = tiles.filter((tile) => rank.has(tile.key));
  placed.sort((a, b) => (rank.get(a.key) ?? 0) - (rank.get(b.key) ?? 0));
  const others = tiles.filter((tile) => !rank.has(tile.key) && !tile.self);
  const own = tiles.filter((tile) => !rank.has(tile.key) && tile.self);
  return [...placed, ...others, ...own];
}

export function resolveStripSide(
  side: StripSide,
  box: { width: number; height: number },
): "right" | "bottom" {
  if (side !== "auto") return side;
  if (box.height <= 0) return "bottom";
  return box.width / box.height >= STRIP_RIGHT_RATIO ? "right" : "bottom";
}

/**
 * The grid that makes `count` tiles of `aspect` as large as possible in
 * `box`: try every column count and keep the widest tile. `gap` is the space
 * between tiles in pixels. Returns the columns and the tile's width; a box
 * with no area answers one column of nothing.
 */
export function bestGrid(
  count: number,
  box: { width: number; height: number },
  gap = 8,
  aspect = 16 / 9,
): { columns: number; tileWidth: number } {
  if (count <= 0 || box.width <= 0 || box.height <= 0) return { columns: 1, tileWidth: 0 };
  let best = { columns: 1, tileWidth: 0 };
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns);
    const byWidth = (box.width - gap * (columns - 1)) / columns;
    const byHeight = ((box.height - gap * (rows - 1)) / rows) * aspect;
    const tileWidth = Math.floor(Math.max(0, Math.min(byWidth, byHeight)));
    if (tileWidth > best.tileWidth) best = { columns, tileWidth };
  }
  return best;
}

export type Arrangement<T> = {
  /** The tile on the stage, or null for a grid of equals. */
  stage: T | null;
  /** Everything else, in order: the strip under Focus, the grid under Grid. */
  rest: T[];
  /** Your own tiles collapsed to the chip (`selfView: "chip"`). */
  collapsed: T[];
  /** Where the strip goes, when there is a stage. */
  side: "right" | "bottom";
};

/**
 * The whole decision for one render. `box` is the area tiles may use, the
 * header and controls already taken off.
 */
export function arrange<T extends LayoutTile>(input: {
  tiles: readonly T[];
  prefs: CallLayoutPrefs;
  staged: string | null;
  order: readonly string[];
  box: { width: number; height: number };
}): Arrangement<T> {
  const { prefs } = input;
  const collapsed = prefs.selfView === "chip" ? input.tiles.filter((tile) => tile.self) : [];
  const shown = prefs.selfView === "chip" ? input.tiles.filter((tile) => !tile.self) : input.tiles;
  const stage = prefs.mode === "focus" ? stageOf(shown, input.staged) : null;
  const rest = orderTiles(
    stage ? shown.filter((tile) => tile.key !== stage.key) : shown,
    input.order,
  );
  return { stage, rest, collapsed, side: resolveStripSide(prefs.stripSide, input.box) };
}

/** The chip's words for what of yours is collapsed. */
export function collapsedLabel(tiles: readonly LayoutTile[]): string {
  const screen = tiles.some((tile) => tile.source === "screen");
  const camera = tiles.some((tile) => tile.source === "camera");
  if (screen && camera) return "You're sharing your screen and camera";
  if (screen) return "You're sharing your screen";
  return "Your camera is on";
}
