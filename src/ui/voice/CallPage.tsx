// The call page: everything about the call in progress, on its own surface.
//
// **A layer over the whole app, not a panel in the thread.** It was the
// latter until 2026-09-08, and that shape had a defect rather than a
// preference behind it: the stage rendered only while the call's own
// conversation was the selected one, so walking back to the list made the
// video disappear and opening Settings made the entire call disappear --
// bar, hang-up and all. Somebody whose peer turned a camera on while they
// were anywhere else pressed "Show video" and got nothing, which is how it
// was reported. Chat.tsx now renders this and the bar around *every*
// screen, so the call outlives wherever you happen to be.
//
// It registers with `useBackLayer` like every other dismissible layer, so
// Android's back gesture and Escape close it and put the app back exactly
// where it was (ui/back.ts).
//
// A shared screen auto-stages on arrival, once. Deliberately once: it is the
// right guess the moment somebody starts sharing, and a wrong one to keep
// re-applying over a person who then pinned a face.
//
// **The layout is decided in layout.ts** (docs/prompts/call-layout-plan.md):
// Focus (a stage and a strip, the strip on the right of a wide window and
// below a tall one) or Grid (equal tiles, as large as the window allows),
// with your own tiles last or collapsed to a chip. Nothing overlaps, because
// on the desktop apps every tile is a native window above this page.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useBackLayer, useOverlayDepth } from "../back";
import { Button, IconButton, LayoutIcon, LockIcon, Popover, XIcon } from "../kit";
import { CallControls } from "./CallControls";
import { voice, type VoiceState } from "../../voice/session";
import { tilesDrawAbovePage } from "../../voice/rules";
import { useVoicePrefs } from "../../voice/hooks";
import { saveVoicePrefs } from "../../voice/prefs";
import { VideoTile } from "./VideoTile";
import { Segmented } from "./ScreenQuality";
import { openPictureInPicture } from "./pip";
import {
  arrange,
  bestGrid,
  collapsedLabel,
  type CallLayoutMode,
  type CallLayoutPrefs,
  type SelfView,
  type StripSide,
} from "./layout";

/** One thing to draw: a person's camera, a person's screen, or our own. */
type Tile = {
  key: string;
  identity: string;
  userId: string;
  name: string;
  source: "camera" | "screen";
  self: boolean;
  micMuted: boolean;
  speaking: boolean;
  encrypted: boolean;
  paused: boolean;
};

function tilesOf(state: VoiceState, selfName: string, selfUserId: string): Tile[] {
  const tiles: Tile[] = [];
  const own: Tile[] = [];
  if (state.camera.on) {
    own.push({
      key: "self/camera",
      identity: "self",
      userId: selfUserId,
      name: `${selfName} (you)`,
      source: "camera",
      self: true,
      micMuted: state.micMuted,
      speaking: false,
      encrypted: state.e2ee,
      paused: state.camera.paused,
    });
  }
  if (state.screen.on) {
    own.push({
      key: "self/screen",
      identity: "self",
      userId: selfUserId,
      name: `${selfName} (you)`,
      source: "screen",
      self: true,
      micMuted: state.micMuted,
      speaking: false,
      encrypted: state.e2ee,
      paused: false,
    });
  }
  for (const participant of state.participants) {
    for (const source of ["camera", "screen"] as const) {
      if (!participant[source]) continue;
      tiles.push({
        key: `${participant.identity}/${source}`,
        identity: participant.identity,
        userId: participant.userId,
        name: participant.name,
        source,
        self: false,
        micMuted: participant.micMuted,
        speaking: participant.speaking,
        encrypted: participant.encrypted,
        // A camera turned off, or an app in the background, is a *muted*
        // publication rather than an absent one (livekit-client mutes and
        // stops the device track; only a screen share is unpublished). So
        // the tile stays and says "camera paused", which is what the plan's
        // §2 asked for instead of a frozen last frame.
        paused: source === "camera" && participant.cameraMuted,
      });
    }
  }
  // Your own last: the strip's default order (layout.ts's `orderTiles`).
  return [...tiles, ...own];
}

function withoutKey({ key: _key, ...rest }: Tile): Omit<Tile, "key"> {
  return rest;
}

/** The size of an element's content box, followed as it changes. */
function useContentSize(): [
  (node: HTMLDivElement | null) => void,
  { width: number; height: number },
] {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    if (!node) return;
    const read = (): void => {
      const style = getComputedStyle(node);
      const width =
        node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const height =
        node.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      setSize((last) =>
        last.width === width && last.height === height ? last : { width, height },
      );
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return [setNode, size];
}

/** The gap between tiles, in px: Tailwind's `gap-2`. */
const GAP = 8;
/** The strip is never thinner than this, whatever the fraction says. */
const STRIP_MIN_PX = 96;

/**
 * The layout menu: Focus or Grid, the strip's side, and your own tiles.
 * Each change is saved at once and applies at once.
 */
function LayoutMenu({
  anchor,
  layout,
  onClose,
}: {
  anchor: HTMLElement | null;
  layout: CallLayoutPrefs;
  onClose: () => void;
}) {
  const save = (patch: Partial<CallLayoutPrefs>): void => {
    saveVoicePrefs({ callLayout: { ...layout, ...patch } });
  };
  return (
    <Popover anchor={anchor} onClose={onClose} label="Call layout">
      <div className="w-64 py-1">
        <Segmented<CallLayoutMode>
          label="Layout"
          options={["focus", "grid"]}
          value={layout.mode}
          format={(mode) => (mode === "focus" ? "Focus" : "Grid")}
          onChange={(mode) => save({ mode })}
        />
        {layout.mode === "focus" && (
          <Segmented<StripSide>
            label="Strip"
            options={["auto", "right", "bottom"]}
            value={layout.stripSide}
            format={(side) => (side === "auto" ? "Auto" : side === "right" ? "Right" : "Bottom")}
            onChange={(stripSide) => save({ stripSide })}
          />
        )}
        <Segmented<SelfView>
          label="Your own video"
          options={["tile", "chip"]}
          value={layout.selfView}
          format={(view) => (view === "tile" ? "Show" : "Collapse")}
          onChange={(selfView) => save({ selfView })}
        />
        <p className="px-2 pt-1 text-xs text-neutral-500 dark:text-neutral-400">
          Saved on this device. Collapsing only changes what you see here.
        </p>
      </div>
    </Popover>
  );
}

export function CallPage({
  state,
  title,
  selfName,
  selfUserId,
  onClose,
}: {
  state: VoiceState;
  /** The conversation's name, so the page says which call this is -- it can
   *  now be open over a screen that has nothing to do with it. */
  title: string;
  selfName: string;
  selfUserId: string;
  onClose: () => void;
}) {
  const layer = useBackLayer(true, onClose);
  const layout = useVoicePrefs().callLayout;
  const [layoutAnchor, setLayoutAnchor] = useState<HTMLElement | null>(null);
  const [setBox, box] = useContentSize();

  // A native video tile sits above everything the page draws (path (b),
  // src-tauri/src/voice/render.rs), so the page says when something is
  // over it: any overlay registered after this one -- a profile card, the
  // photo viewer, the incoming-call sheet. The decision is the back
  // stack's overlay count against this layer's own position; the transport
  // that has no native tiles ignores the call.
  const overlays = useOverlayDepth();
  useEffect(() => {
    const own = layer.current;
    voice.setSurfaceCovered("page", own !== null && overlays > own + 1);
  }, [overlays, layer]);
  useEffect(() => () => voice.setSurfaceCovered("page", false), []);

  // Escape closes it on a keyboard, the same as back does on a phone, and
  // through the same registration above -- not a listener of its own. It
  // had one, on the window, and one Escape over Settings closed the page
  // *and* Settings, because Panel had its own too (W-103, 2026-09-26).

  // A transport that cannot render video has no tiles to draw, not even
  // dead ones: drawing a `<video>` nothing can ever attach to would be a
  // black rectangle with somebody's name under it. The empty state says
  // the true thing instead, and offers the same way out the bar does.
  //
  // Which transports those are has narrowed twice, so read the capability
  // rather than assuming the engine: the desktop shell's own engine
  // renders on macOS (stage 3N, 2026-09-08) and on Windows (stage W3,
  // 2026-09-10, a child HWND over the page). Opening a *camera*, which
  // Windows could not do until W4, is a different question and one the
  // buttons ask, not this branch.
  const canRender = state.capabilities.renderVideo;
  const tiles = canRender ? tilesOf(state, selfName, selfUserId) : [];
  const { stage, rest, collapsed, side } = arrange({
    tiles,
    prefs: layout,
    staged: state.staged,
    // The strip's own order is stage 3's (drag to reorder); until then it is
    // arrival order with your own last.
    order: [],
    box,
  });
  // Where the shell draws the picture over this page, every tile's chrome
  // moves out from under it: a click there never reaches the page and no
  // hover is ever seen (row D-45). Decided once, here, and passed down --
  // no component asks which transport it got.
  const above = tilesDrawAbovePage(state);

  // Auto-stage the first screen that arrives, once per screen. A ref rather
  // than state: this must not re-run when the stage changes, or unpinning a
  // screen would immediately re-stage it.
  const autoPinned = useRef<string | null>(null);
  useEffect(() => {
    const screen = state.participants.find((participant) => participant.screen);
    if (!screen) {
      autoPinned.current = null;
      return;
    }
    if (autoPinned.current === screen.identity) return;
    autoPinned.current = screen.identity;
    voice.stage(`${screen.identity}/screen`);
  }, [state.participants]);

  const pip = state.capabilities.pictureInPicture;
  // One tile's props, wherever the layout puts it. `key` is React's, not a
  // prop: spreading a Tile whole would set it twice.
  const tileProps = (tile: Tile) => ({
    ...withoutKey(tile),
    above,
    pinned: state.staged === tile.key,
    onPin: () => voice.stage(state.staged === tile.key ? null : tile.key),
    onPip:
      pip && !tile.self
        ? () =>
            void openPictureInPicture({
              identity: tile.identity,
              source: tile.source,
              name: tile.name,
            })
        : undefined,
  });

  // The strip's thickness along the stage axis: its width on the right, its
  // height below.
  const stripPx = Math.max(
    STRIP_MIN_PX,
    Math.round(layout.stripSize * (side === "right" ? box.width : box.height)),
  );
  const grid = stage ? null : bestGrid(rest.length, box, GAP);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Call — ${title}`}
      className="fixed inset-0 z-40 flex flex-col bg-neutral-950"
      // `fixed inset-0` is positioned against the viewport, which is
      // exactly what escapes the safe-area padding index.css puts on the
      // app root -- so on hardware whose edges are not rectangles the
      // header drew *under* the clock and the Dynamic Island. Seen on the
      // iOS simulator, 2026-09-08; `PhotoViewer` is fixed for the same
      // reason and pays the same tax. The background stays black through
      // the inset strips, which is what a video surface wants anyway.
      style={{
        paddingTop: "env(safe-area-inset-top, 0px)",
        paddingBottom: "env(safe-area-inset-bottom, 0px)",
        paddingLeft: "env(safe-area-inset-left, 0px)",
        paddingRight: "env(safe-area-inset-right, 0px)",
      }}
    >
      <header className="flex items-center gap-3 border-b border-neutral-800 px-3 py-2">
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5 text-sm font-medium text-neutral-100">
            <span className="min-w-0 truncate">{title}</span>
            {state.e2ee ? (
              <LockIcon className="h-3.5 w-3.5 shrink-0 text-accent-400" />
            ) : (
              <span className="shrink-0 rounded bg-amber-900 px-1.5 py-0.5 text-[0.625rem] font-medium uppercase tracking-wide text-amber-200">
                Not end-to-end encrypted
              </span>
            )}
          </span>
          <span className="block truncate text-xs text-neutral-400">
            {state.participants.length === 0
              ? "Nobody else here yet"
              : `${state.participants.length + 1} people`}
            {state.quality === "poor" && " · poor connection"}
            {state.quality === "lost" && " · connection lost"}
          </span>
        </span>
        {canRender && (
          <IconButton
            label="Call layout"
            onClick={(event) => setLayoutAnchor(layoutAnchor ? null : event.currentTarget)}
            className="!text-neutral-300 hover:!text-white"
          >
            <LayoutIcon />
          </IconButton>
        )}
        <IconButton
          label="Close the call page"
          onClick={onClose}
          className="!text-neutral-300 hover:!text-white"
        >
          <XIcon />
        </IconButton>
      </header>

      {tiles.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          {canRender ? (
            <>
              <p className="text-sm text-neutral-400">
                Nobody has a camera or a screen on yet.
              </p>
              <p className="max-w-xs text-xs text-neutral-500">
                Turn yours on below, or leave this open — anybody who starts
                will appear here.
              </p>
            </>
          ) : (
            <>
              <p className="text-sm text-neutral-400">
                This device is using its own audio engine, which cannot show
                video.
              </p>
              <p className="max-w-xs text-xs text-neutral-500">
                Switching for this call reconnects it through the browser
                engine — a second or two of silence. Your setting is not
                changed.
              </p>
              {state.engineOverride === null && (
                <Button size="sm" onClick={() => void voice.switchEngineForThisCall()}>
                  Switch engine for this call
                </Button>
              )}
            </>
          )}
        </div>
      ) : null}

      {collapsed.length > 0 && (
        // Your own tiles, collapsed (layout.ts's `selfView: "chip"`): one line
        // of page, never a video, so it costs no render and covers nothing.
        <div className="flex items-center gap-2 border-b border-neutral-800 px-3 py-1.5 text-xs text-neutral-300">
          <span className="min-w-0 flex-1 truncate">
            {collapsedLabel(collapsed)} · preview collapsed
          </span>
          <button
            type="button"
            onClick={() => saveVoicePrefs({ callLayout: { ...layout, selfView: "tile" } })}
            className="shrink-0 rounded px-2 py-0.5 font-medium text-accent-300 hover:bg-white/10"
          >
            Show
          </button>
        </div>
      )}

      {tiles.length > 0 && (
        <div
          ref={setBox}
          className={`flex min-h-0 flex-1 gap-2 p-2 ${
            stage && side === "right" ? "flex-row" : "flex-col"
          }`}
          data-video-clip=""
        >
          {stage ? (
            <>
              <div className="min-h-0 min-w-0 flex-1">
                <VideoTile {...tileProps(stage)} large />
              </div>
              {rest.length > 0 && (
                <div
                  // Its own clip: a tile scrolled out of the strip is cut at
                  // the strip's edge, natively too (transport-native.ts reads
                  // the nearest `[data-video-clip]`).
                  data-video-clip=""
                  className={`flex shrink-0 gap-2 ${
                    side === "right" ? "flex-col overflow-y-auto" : "flex-row overflow-x-auto"
                  }`}
                  style={side === "right" ? { width: stripPx } : { height: stripPx }}
                >
                  {rest.map((tile) => (
                    <VideoTile
                      key={tile.key}
                      {...tileProps(tile)}
                      sizing={
                        side === "right"
                          ? "w-full aspect-video shrink-0"
                          : "h-full aspect-video shrink-0"
                      }
                    />
                  ))}
                </div>
              )}
            </>
          ) : (
            <div className="flex h-full flex-wrap content-center justify-center gap-2">
              {rest.length === 0 && (
                <p className="text-sm text-neutral-400">
                  Nobody else has a camera or a screen on.
                </p>
              )}
              {rest.map((tile) => (
                <div key={tile.key} style={{ width: grid?.tileWidth ?? 0 }}>
                  <VideoTile {...tileProps(tile)} />
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/*
        The controls live on the page as well as in the bar, because the bar
        is behind this layer: a page you cannot hang up from would be a trap.
      */}
      <CallControls dark />

      {layoutAnchor && (
        <LayoutMenu
          anchor={layoutAnchor}
          layout={layout}
          onClose={() => setLayoutAnchor(null)}
        />
      )}
    </div>
  );
}
