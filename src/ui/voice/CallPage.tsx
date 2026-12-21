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
//
// **Stage 3** (the same plan): the divider between stage and strip resizes
// the strip (StripDivider.tsx), and a tile dragged by its caption swaps with
// another or takes the stage (useTileDrag.ts); every move is also in each
// tile's `⋯` menu. The strip's order is per call and in memory only
// (strip-order.ts), so it survives closing and reopening this page during
// the call and is gone with it.

import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { useBackLayer, useOverlayDepth } from "../back";
import {
  Button,
  IconButton,
  LayoutIcon,
  LockIcon,
  MicOffIcon,
  Popover,
  ScreenShareIcon,
  SpeakerIcon,
  UsersIcon,
  VideoIcon,
  XIcon,
} from "../kit";
import { UserAvatar } from "../UserAvatar";
import { openProfile } from "../profile";
import { participantRows } from "./participants";
import { CallControls } from "./CallControls";
import { voice, type VoiceState } from "../../voice/session";
import { tilesDrawAbovePage } from "../../voice/rules";
import { useVoicePrefs } from "../../voice/hooks";
import { saveVoicePrefs } from "../../voice/prefs";
import { VideoTile, type TileAction, type TileDragLook } from "./VideoTile";
import { StripDivider } from "./StripDivider";
import { screenToStage } from "./auto-stage";
import { useStripOrder } from "./strip-order";
import { useTileDrag } from "./useTileDrag";
import { Segmented } from "./ScreenQuality";
import { openPictureInPicture, setPopOutOnTop } from "./pip";
import {
  arrange,
  bestGrid,
  collapsedLabel,
  moveInOrder,
  planDrop,
  stageOf,
  stripPixels,
  swapWithStage,
  type DropTarget,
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

/** The words under the pointer while a tile is dragged. */
function dragLabel(tiles: readonly Tile[], key: string, target: DropTarget | null): string {
  const nameOf = (k: string): string => {
    const tile = tiles.find((t) => t.key === k);
    if (!tile) return "this";
    return tile.source === "screen" ? `${tile.name} · screen` : tile.name;
  };
  if (!target) return nameOf(key);
  if (target.kind === "stage") return `Show ${nameOf(key)} on stage`;
  return `Swap with ${nameOf(target.key)}`;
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
 * The fallback for a tile drag that stops arriving once the pointer crosses
 * a native tile (call-layout-plan.md stage 3, row D-118): cover the page's
 * own surface for the length of the drag, so the videos blank and the
 * pointer is the page's again. Off: the drag is *believed* to keep arriving
 * (Windows' SetCapture, AppKit's mouseDragged) and blanking every video on
 * every drag is a real cost. Turning it on is this one line; it applies only
 * where tiles draw above the page, since a webview tile never swallows the
 * pointer and covering would hide video for nothing. The divider is left
 * out on purpose: following it is what row D-119 reads.
 */
const COVER_PAGE_WHILE_DRAGGING = false;

/**
 * The layout menu: Focus or Grid, the strip's side, and your own tiles.
 * Each change is saved at once and applies at once.
 */
function LayoutMenu({
  anchor,
  layout,
  popOut,
  onClose,
}: {
  anchor: HTMLElement | null;
  layout: CallLayoutPrefs;
  /** The engine's picture-in-picture is a window of the shell's
   *  (`capabilities.popOut`), which has a *Keep on top* of its own. */
  popOut: boolean;
  onClose: () => void;
}) {
  const onTop = useVoicePrefs().popOutOnTop;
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
        {popOut && (
          <Segmented<"top" | "normal">
            label="Picture in picture"
            options={["top", "normal"]}
            value={onTop ? "top" : "normal"}
            format={(word) => (word === "top" ? "Keep on top" : "Normal")}
            onChange={(word) => {
              saveVoicePrefs({ popOutOnTop: word === "top" });
              setPopOutOnTop(word === "top");
            }}
          />
        )}
        <p className="px-2 pt-1 text-xs text-neutral-500 dark:text-neutral-400">
          Saved on this device. Collapsing only changes what you see here.
        </p>
      </div>
    </Popover>
  );
}

/**
 * Who is in the call. A Popover, never a panel in the page: a native tile is
 * drawn above everything the page paints, so the list must not sit over one.
 * Opening it registers a back layer (the Popover does), which the page reports
 * as a covered surface.
 */
function ParticipantsMenu({
  anchor,
  state,
  selfName,
  selfUserId,
  onClose,
}: {
  anchor: HTMLElement | null;
  state: VoiceState;
  selfName: string;
  selfUserId: string;
  onClose: () => void;
}) {
  const rows = participantRows(
    {
      userId: selfUserId,
      name: selfName,
      micMuted: state.micMuted,
      cameraOn: state.camera.on && !state.camera.paused,
      sharing: state.screen.on,
    },
    state.participants,
  );
  return (
    <Popover anchor={anchor} onClose={onClose} label="Participants">
      <ul className="w-72 py-1" aria-label="Participants">
        {rows.map((row) => (
          <li key={row.key} className="flex items-center gap-2 px-2 py-1.5">
            <button
              type="button"
              disabled={row.self}
              onClick={(event) =>
                openProfile({
                  userId: row.userId,
                  anchor: event.currentTarget,
                  hint: null,
                })
              }
              className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default"
            >
              <UserAvatar userId={row.userId} name={row.name} size="sm" />
              <span className="min-w-0 flex-1 truncate text-sm">{row.name}</span>
            </button>
            <span className="flex shrink-0 items-center gap-1 text-neutral-500 dark:text-neutral-400">
              {row.speaking && <SpeakerIcon className="h-4 w-4 text-accent-400" />}
              {row.micMuted && <MicOffIcon className="h-4 w-4" />}
              {row.cameraOn && <VideoIcon className="h-4 w-4" />}
              {row.sharing && <ScreenShareIcon className="h-4 w-4" />}
            </span>
            {!row.self && (
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                defaultValue={row.volume}
                aria-label={`Volume for ${row.name}`}
                onChange={(event) => voice.setVolume(row.userId, Number(event.currentTarget.value))}
                className="w-16 shrink-0"
              />
            )}
          </li>
        ))}
      </ul>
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
  const [peopleAnchor, setPeopleAnchor] = useState<HTMLElement | null>(null);
  const [setBox, box] = useContentSize();
  // The divider's size while it is being dragged; saved on release only.
  const [liveStripSize, setLiveStripSize] = useState<number | null>(null);
  const [tileDragging, setTileDragging] = useState(false);
  const [order, setOrder] = useStripOrder(state.call?.id ?? null);

  // A native video tile sits above everything the page draws (path (b),
  // src-tauri/src/voice/render.rs), so the page says when something is
  // over it: any overlay registered after this one -- a profile card, the
  // photo viewer, the incoming-call sheet. The decision is the back
  // stack's overlay count against this layer's own position; the transport
  // that has no native tiles ignores the call.
  const overlays = useOverlayDepth();
  const above = tilesDrawAbovePage(state);
  const coverForDrag = COVER_PAGE_WHILE_DRAGGING && above && tileDragging;
  useEffect(() => {
    const own = layer.current;
    voice.setSurfaceCovered("page", coverForDrag || (own !== null && overlays > own + 1));
  }, [overlays, layer, coverForDrag]);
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
    // What somebody arranged, then arrivals, your own last (orderTiles).
    order,
    box,
  });
  // `above` (decided once, above, and passed down -- no component asks
  // which transport it got): where the shell draws the picture over this
  // page, every tile's chrome moves out from under it, since a click there
  // never reaches the page and no hover is ever seen (row D-45).
  const restKeys = rest.map((tile) => tile.key);
  const stageKey = stage?.key ?? null;

  // Every move, by drag or by menu, goes through here: the order is the
  // strip as drawn now, rewritten whole, so placed tiles keep their places
  // when somebody joins (orderTiles puts newcomers after them).
  const showOnStage = (key: string): void => {
    if (layout.mode === "grid") {
      // A grid has no stage to show it on; asking for one means Focus.
      saveVoicePrefs({ callLayout: { ...layout, mode: "focus" } });
    }
    setOrder(swapWithStage(restKeys, key, stageKey));
    voice.stage(key);
  };
  const tileDrag = useTileDrag({
    onDrop: (from: string, target: DropTarget) => {
      const plan = planDrop(from, target, restKeys, stageKey);
      if (!plan) return;
      setOrder(plan.order);
      if (plan.stage) voice.stage(plan.stage);
    },
    onDragging: setTileDragging,
  });
  const dragLook = (key: string): TileDragLook =>
    tileDrag.drag?.key === key
      ? "dragging"
      : tileDrag.drag?.target?.key === key
        ? "target"
        : tileDrag.holding === key
          ? "holding"
          : null;

  // Auto-stage the first screen that arrives, once per share and per call,
  // whatever this page does meanwhile (auto-stage.ts).
  const callId = state.call?.id ?? null;
  useEffect(() => {
    const identity = screenToStage(callId, state.participants);
    if (identity !== null) voice.stage(`${identity}/screen`);
  }, [callId, state.participants]);

  // One entry, either mechanism: the browser's window on the webview
  // engine, the shell's own on the native one (pip.ts decides which).
  const pip = state.capabilities.pictureInPicture || state.capabilities.popOut;
  const inGrid = layout.mode === "grid";
  // One tile's props, wherever the layout puts it. `key` is React's, not a
  // prop: spreading a Tile whole would set it twice.
  const tileProps = (tile: Tile) => {
    const onPip =
      // A paused camera has no picture to pop out, and PipHost would close
      // the window as it opened.
      pip && !tile.self && !tile.paused
        ? () =>
            void openPictureInPicture({
              identity: tile.identity,
              source: tile.source,
              name: tile.name,
            })
        : undefined;
    const onStage = tile.key === stageKey;
    const at = restKeys.indexOf(tile.key);
    // The `⋯` menu: every drag, without dragging (and the keyboard's way).
    const actions: TileAction[] = [];
    if (onStage) {
      // Only when taking it off would change something: the page's own
      // choice (stageOf with nothing staged) may be this same tile.
      const auto = stageOf(
        layout.selfView === "chip" ? tiles.filter((t) => !t.self) : tiles,
        null,
      );
      if (state.staged === tile.key && auto?.key !== tile.key) {
        actions.push({ label: "Take off the stage", onSelect: () => voice.stage(null) });
      }
    } else {
      actions.push({ label: "Show on stage", onSelect: () => showOnStage(tile.key) });
      if (restKeys.length > 1) {
        actions.push(
          {
            label: "Move earlier",
            disabled: at <= 0,
            onSelect: () => setOrder(moveInOrder(restKeys, tile.key, -1)),
          },
          {
            label: "Move later",
            disabled: at < 0 || at >= restKeys.length - 1,
            onSelect: () => setOrder(moveInOrder(restKeys, tile.key, 1)),
          },
        );
      }
    }
    if (onPip) actions.push({ label: "Picture in picture", onSelect: onPip });
    // Dragging needs somewhere to drop: another tile, or the stage.
    const draggable = rest.length + (stage ? 1 : 0) > 1;
    return {
      ...withoutKey(tile),
      above,
      // A grid has no stage, so nothing is pinned in one, and pinning there
      // means what the menu's "Show on stage" does.
      pinned: !inGrid && state.staged === tile.key,
      onPin: () => {
        if (inGrid) showOnStage(tile.key);
        else voice.stage(state.staged === tile.key ? null : tile.key);
      },
      onPip,
      actions,
      dragHandle: draggable ? tileDrag.handle(tile.key) : undefined,
      dragLook: dragLook(tile.key),
    };
  };

  // The strip's thickness along the stage axis: its width on the right, its
  // height below. The live size while the divider is dragged, the saved one
  // otherwise.
  const stripSize = liveStripSize ?? layout.stripSize;
  const stageAxis = side === "right" ? box.width : box.height;
  const stripPx = stripPixels(stripSize, stageAxis, GAP, STRIP_MIN_PX);
  const commitStripSize = useCallback(
    (next: number) => saveVoicePrefs({ callLayout: { ...layout, stripSize: next } }),
    [layout],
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
        <IconButton
          label="Participants"
          onClick={(event) => setPeopleAnchor(peopleAnchor ? null : event.currentTarget)}
          className="!text-neutral-300 hover:!text-white"
        >
          <span className="flex items-center gap-1 text-xs">
            <UsersIcon />
            {state.participants.length + 1}
          </span>
        </IconButton>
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
              <div ref={tileDrag.zone(stage.key, "stage")} className="min-h-0 min-w-0 flex-1">
                <VideoTile {...tileProps(stage)} large />
              </div>
              {rest.length > 0 && (
                <StripDivider
                  side={side}
                  size={stripSize}
                  axisPx={stageAxis}
                  gap={GAP}
                  onLive={setLiveStripSize}
                  onCommit={commitStripSize}
                />
              )}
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
                      rootRef={tileDrag.zone(tile.key, "tile")}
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
                <div
                  key={tile.key}
                  ref={tileDrag.zone(tile.key, "tile")}
                  style={{ width: grid?.tileWidth ?? 0 }}
                >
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

      {tileDrag.drag && (
        // What is being moved, under the pointer. Page chrome, so it shows
        // over the gaps and captions and goes under a native tile's picture;
        // the target's own caption outline is the part that always shows.
        <div
          aria-hidden="true"
          className="pointer-events-none fixed z-50 max-w-56 truncate rounded bg-neutral-800/90 px-2 py-1 text-xs text-white shadow-lg"
          style={{ left: tileDrag.drag.x + 12, top: tileDrag.drag.y + 12 }}
        >
          {dragLabel(tiles, tileDrag.drag.key, tileDrag.drag.target)}
        </div>
      )}

      {peopleAnchor && (
        <ParticipantsMenu
          anchor={peopleAnchor}
          state={state}
          selfName={selfName}
          selfUserId={selfUserId}
          onClose={() => setPeopleAnchor(null)}
        />
      )}
      {layoutAnchor && (
        <LayoutMenu
          anchor={layoutAnchor}
          layout={layout}
          popOut={state.capabilities.popOut}
          onClose={() => setLayoutAnchor(null)}
        />
      )}
    </div>
  );
}
